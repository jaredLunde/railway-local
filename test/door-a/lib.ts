// Door A's harness, shared mechanics (docs/design/workspace.md 6.1 to 6.6; build step 10).
//
// Door A: the host's agent runs INSIDE the base sandbox; the T3 Code desktop app on the person's machine shows that
// sandbox as a remote environment. What the product does today is `railway_open` (mcp/open.ts): it prepares the
// sandbox. What it does not do, and this harness therefore does as a STAND-IN (test/door-a/door.ts): start T3's
// server in the sandbox, hold the port forward, create the pairing and hand the desktop app the link.
//
// Nothing here edits a file of the existing harness; the run, checks and report are test/loops/lib.ts's, the exec
// into a sandbox is src/sandbox.ts's, and the film is encoded by test/t3/encode.swift.
//
// Rules this file keeps (docs/DIRECTIVES.md, and the coordinator's for this work):
//   - raildev only; nothing under ~/.t3, ~/.ssh, ~/.railway or the owner's keychain is written;
//   - the model login for the agent inside is read from ~/.ubersandbox-claude-token when that file exists, passed
//     ONLY on the standard input of the one SSH session that starts T3's server (so it is in that process's
//     environment and in no command line, no file on the sandbox's disk, no report);
//   - an SSH key is made for the run, registered with the raildev account, and deleted again by `down`.
import { spawn, spawnSync } from "node:child_process";
// A bare `node --test` in this checkout runs every file under test/ as a test, these live harnesses included (it
// happened: a second up, a down that destroyed a run's captures and killed its app). Under the test runner, nothing here runs.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);

import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

export const REPO = join(import.meta.dirname, "..", "..");
export const RUNS = join(import.meta.dirname, "runs");
export const T3_BIN = process.env.T3_BIN ?? join(homedir(), ".t3", "bin", "t3");
export const DESKTOP_APP = process.env.T3_DESKTOP_APP ?? "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)";
export const TOKEN_FILE = join(homedir(), ".ubersandbox-claude-token");
export const SSH_HOST = "ssh.railway-develop.com";
export const SSH_PORT = 2222;
/** The same denials the door-B harness gives its threads (test/loops/lib.ts), in the agent's own user settings in the sandbox. */
export const KEEP_OFF_THE_CLI = ["Bash(railway:*)", "Bash(mise x railway:*)", "Bash(npx railway:*)", "Edit(~/.railway/**)", "Write(~/.railway/**)", "Read(~/.railway/**)"];

process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");

export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
export const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
export const option = (name: string, fallback = ""): string => {
  const args = process.argv.slice(2);
  const index = args.indexOf(name);
  return index === -1 ? fallback : (args[index + 1] ?? fallback);
};
export const flag = (name: string): boolean => process.argv.slice(2).includes(name);

// ---- coordination: the hold, a functional slot, the thread lock ------------------------------------------------------

const HOLD = "/tmp/raildev-hold";
const LOCK = "/tmp/t3-harness.lock";
/** Door A's own thread lock (the coordinator's rule from S5 on): its app is isolated and its agent runs in the sandbox, so a door A thread and a door B thread may run at the same time. */
const DOOR_A_LOCK = "/tmp/t3-door-a.lock";
const who = (why: string): string => `door-A agent (test/door-a): ${why}\npid ${process.pid}, since ${new Date().toISOString().slice(11, 19)}Z\n`;

/** Waits while a Backboard reload window is being made (the coordinator's /tmp/raildev-hold). */
export async function waitForHold(): Promise<number> {
  const began = Date.now();
  while (existsSync(HOLD)) await sleep(5000);
  return Date.now() - began;
}

/** One of the two general functional slots, taken only when no timing run holds the lock. Returns its path. */
export async function takeSlot(why: string): Promise<string> {
  for (;;) {
    await waitForHold();
    const timing = existsSync(LOCK) && (!existsSync(join(LOCK, "owner")) || readFileSync(join(LOCK, "owner"), "utf8").split("\n")[0]!.trim() === "timing");
    if (!timing) {
      for (const slot of ["/tmp/raildev-slot-1", "/tmp/raildev-slot-2"]) {
        try {
          mkdirSync(slot);
          writeFileSync(join(slot, "owner"), who(why));
          return slot;
        } catch {
          // Held by someone else.
        }
      }
    }
    await sleep(5000);
  }
}

/** Door A's thread lock, shaped as the harness lock is (a directory with an owner file whose first line is `thread`). */
export async function takeThreadLock(why: string): Promise<string> {
  for (;;) {
    await waitForHold();
    try {
      mkdirSync(DOOR_A_LOCK);
      writeFileSync(join(DOOR_A_LOCK, "owner"), `thread\n${who(why)}`);
      return DOOR_A_LOCK;
    } catch {
      await sleep(5000);
    }
  }
}

/** Releases a slot or the lock this process (or an earlier stage of this run, by its own record) took. Never one it does not hold. */
export function release(held: string | undefined): void {
  if (!held || !existsSync(held)) return;
  const owner = existsSync(join(held, "owner")) ? readFileSync(join(held, "owner"), "utf8") : "";
  if (!owner.includes("door-A agent (test/door-a)")) return;
  rmSync(join(held, "owner"), { force: true });
  try {
    rmdirSync(held);
  } catch {
    // Not empty: not ours to force.
  }
}

// ---- the run's state, kept between stages -------------------------------------------------------------------------------

export interface DoorState {
  label: string;
  /** Everything of the run that is not evidence: the checkout copy, the key, the desktop app's own home. Outside the repository. */
  dir: string;
  startedAt: string;
  commit: string;
  gitStatus: string[];
  copy?: { temp: string; base: string; project: string; trace: string };
  projectId?: string;
  environmentId?: string;
  slug?: string;
  sandbox?: { id: string; name: string; size?: string };
  /** Every sandbox this run made, to be destroyed by id. */
  created: string[];
  /** Which fixture's project the run is in, when not the launchpad fixture: "ship" is the ship copy (story S4). */
  fixture?: "ship";
  ssh?: { key: string; knownHosts: string; keyId: string };
  host?: { version: string; remotePort: number };
  held?: { slot?: string; lock?: string };
  desktop?: { pid: number; debugPort: number; home: string };
  doors: Record<string, { pid: number; localPort: number; remotePort: number; sandboxId: string; linkFile: string; log: string }>;
}

export const stateFile = (label: string): string => join(RUNS, label, "state.json");
export function loadState(label: string): DoorState {
  return JSON.parse(readFileSync(stateFile(label), "utf8")) as DoorState;
}
export function saveState(state: DoorState): void {
  mkdirSync(join(RUNS, state.label), { recursive: true });
  writeFileSync(stateFile(state.label), `${JSON.stringify(state, null, 2)}\n`);
  // The copy that is committed as evidence: state.json itself holds this machine's paths and is not committed.
  writeFileSync(join(RUNS, state.label, "state.public.json"), `${redact(JSON.stringify(state, null, 2))}\n`);
}

/**
 * Evidence never holds personal details: an account object (name, user name, e-mail, workspaces) that a product
 * answer may carry, any e-mail address, and this machine's home directory are taken out of text before it is kept.
 */
export function redact(text: string): string {
  return text
    .replace(/"account":\s*\{"user":\s*\{[^}]*\}(,\s*"workspaces":\s*\[[^\]]*\]?)?\}?/g, '"account":"<account>"')
    .replace(/"(name|username|email)":\s*"[^"]*"(?=[^{}]*"(email|username)":)/g, '"$1":"<account>"')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[a-z]{2,}/g, "<account>")
    // The Mac's own name, as the app shows this device ("<someone>'s MacBook Pro").
    .replace(/[^\s"|,;:]+[’']s (MacBook|Mac|iMac)( (Pro|Air|mini|Studio))?/g, "<this Mac>")
    .split(homedir()).join("~")
    .split(userInfo().username).join("<user>");
}
export const evidenceDir = (state: DoorState): string => join(RUNS, state.label);

/** The commit and the uncommitted paths of the working tree: what is synced into a sandbox is the tree, not the commit. */
export function treeFacts(): { commit: string; gitStatus: string[] } {
  const git = (...args: string[]): string => spawnSync("git", ["-C", REPO, ...args], { encoding: "utf8" }).stdout.trim();
  return { commit: git("rev-parse", "--short", "HEAD"), gitStatus: git("status", "--short").split("\n").filter(Boolean) };
}

// ---- raildev -------------------------------------------------------------------------------------------------------------

/** Mints a token (held in memory and in this process's environment only) and aims the client at raildev. */
export async function aimAtRaildev(): Promise<void> {
  const { mintToken } = await import("../../src/raildev.ts");
  const { useTarget } = await import("../../src/sandbox.ts");
  process.env.RLOCAL_RAILDEV_TOKEN = await mintToken();
  await useTarget("raildev");
}

/** One command in a sandbox through the client's own exec. Reads only, or idempotent writes: it is tried again when the API was away. */
export async function execInSandbox(state: DoorState, command: string, timeoutMs = 90_000, sandboxId = state.sandbox!.id): Promise<{ status: number; output: string }> {
  const { execIn } = await import("../../src/sandbox.ts");
  const box = { id: sandboxId, project: state.projectId!, environment: state.environmentId!, domains: {} };
  let last = { status: 1, output: "" };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    last = await execIn(state.copy!.project, box as never, command, { timeoutMs });
    if (last.status !== 124 && last.status !== 127 && !/ECONNREFUSED|UNAVAILABLE|socket hang up|fetch failed/i.test(last.output)) break;
    await sleep(8000);
  }
  return last;
}

// ---- SSH: a key for the run, registered with the raildev account ---------------------------------------------------------

export async function ensureSshKey(state: DoorState): Promise<NonNullable<DoorState["ssh"]>> {
  if (state.ssh && existsSync(state.ssh.key)) return state.ssh;
  const { raildevGql } = await import("../../src/raildev.ts");
  const key = join(state.dir, "id_door_a");
  if (!existsSync(key)) {
    const made = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `door-a-harness-${state.label}`, "-f", key], { encoding: "utf8" });
    if (made.status !== 0) throw new Error(`ssh-keygen: ${made.stderr.trim()}`);
  }
  const created = await raildevGql<{ sshPublicKeyCreate: { id: string } }>(`mutation($input: SshPublicKeyCreateInput!) { sshPublicKeyCreate(input: $input) { id name fingerprint } }`, { input: { name: `door-a-harness-${state.label}`, publicKey: readFileSync(`${key}.pub`, "utf8").trim() } });
  state.ssh = { key, knownHosts: join(state.dir, "known_hosts"), keyId: created.sshPublicKeyCreate.id };
  saveState(state);
  return state.ssh;
}

export async function deleteSshKey(state: DoorState): Promise<boolean> {
  if (!state.ssh?.keyId) return true;
  const { raildevGql } = await import("../../src/raildev.ts");
  try {
    await raildevGql(`mutation($id: String!) { sshPublicKeyDelete(id: $id) }`, { id: state.ssh.keyId });
  } catch (error) {
    if (!/not found/i.test(String(error))) return false;
  }
  return true;
}

/** ssh's own arguments for a sandbox: the run's key and its own known_hosts, never the owner's ~/.ssh. `-F none` keeps the owner's config out. */
export function sshArgs(state: DoorState, sandboxId = state.sandbox!.id): string[] {
  const ssh = state.ssh!;
  return ["-F", "none", "-i", ssh.key, "-o", "IdentitiesOnly=yes", "-o", `UserKnownHostsFile=${ssh.knownHosts}`, "-o", "StrictHostKeyChecking=accept-new", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "LogLevel=ERROR", "-p", String(SSH_PORT), "-l", `sbx:${state.environmentId}:${sandboxId}`];
}

/**
 * A POSIX script on a sandbox's `bash -s` over SSH, with optional lines put in front of it on standard input (how a
 * secret reaches a process without being in any command line). The spike saw about one connection in fifteen
 * refused with "can't verify your SSH key right now": a refusal before anything ran is tried again, and counted.
 */
export async function sshScript(state: DoorState, script: string, options: { sandboxId?: string; timeoutMs?: number } = {}): Promise<{ status: number; stdout: string; stderr: string; refusals: number; ms: number }> {
  const began = Date.now();
  let refusals = 0;
  for (;;) {
    const ran = await new Promise<{ status: number; stdout: string; stderr: string }>(resolve => {
      const child = spawn("ssh", [...sshArgs(state, options.sandboxId), SSH_HOST, "bash -s"], { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 120_000);
      child.stdout.on("data", chunk => (stdout += chunk));
      child.stderr.on("data", chunk => (stderr += chunk));
      child.on("close", code => {
        clearTimeout(timer);
        resolve({ status: code ?? 137, stdout, stderr });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(script);
    });
    const refused = ran.status === 255 && ran.stdout === "" && /verify your SSH key|Permission denied|Connection (closed|reset|refused)|kex_exchange|timed out/i.test(ran.stderr);
    if (!refused || refusals >= 5) return { ...ran, refusals, ms: Date.now() - began };
    refusals += 1;
    await sleep(2000 * refusals);
  }
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/** The forward T3's own launcher holds (`-N -L`, packages/ssh/src/tunnel.ts), with the run's key. */
export function holdForward(state: DoorState, localPort: number, remotePort: number, sandboxId = state.sandbox!.id): ChildProcess {
  return spawn("ssh", [...sshArgs(state, sandboxId), "-o", "ExitOnForwardFailure=yes", "-o", "ControlMaster=no", "-o", "ControlPath=none", "-n", "-N", "-L", `${localPort}:127.0.0.1:${remotePort}`, SSH_HOST], { stdio: ["ignore", "ignore", "pipe"] });
}

export async function httpStatus(url: string, timeoutMs = 4000): Promise<number> {
  try {
    const answer = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
    await answer.arrayBuffer().catch(() => {});
    return answer.status;
  } catch {
    return 0;
  }
}

// ---- T3's server in the sandbox ------------------------------------------------------------------------------------------

export const localT3Version = (): string => (/v(\d+\.\d+\.\d+\S*)/.exec(spawnSync(T3_BIN, ["--version"], { encoding: "utf8" }).stdout)?.[1] ?? "");
export const hostBin = (version: string): string => `/root/.t3/runtime/versions/${version}/t3`;

/**
 * Installs (when absent) and starts (when not running) T3's server in the sandbox, as root, in the project's
 * directory. The archive, its checksum file and the place it is unpacked are the ones T3's own SSH launcher uses
 * (read in packages/ssh/src/tunnel.ts at v0.1.13: ~/.t3/runtime/versions/<version>, `.install-complete`), so a
 * later open by T3's own launcher finds it warm. This is a stand-in for that launcher, not a copy of it.
 *
 * The first line of standard input is the model login ("" when there is none); it becomes CLAUDE_CODE_OAUTH_TOKEN in
 * the server's environment and nothing else. Every step prints `__<step> <outcome>`.
 */
export function hostScript(input: { version: string; port: number; projectDir: string; browserSandboxOff: boolean; isSandbox: boolean; register?: "wide" | "claude" | "none"; keeper?: boolean; settle?: boolean }): string {
  const providers = input.register === "claude" ? '["claude"]' : '["claude", "/t3 __process-launcher", "t3-resource-monitor", "/opt/rlocal/mcp/server.ts", "read -r _ <&4"]';
  const runtime = `/root/.t3/runtime/versions/${input.version}`;
  const env = ["T3CODE_NO_BROWSER=1", "CLAUDE_CODE_MCP_STARTUP_WAIT_MS=8000", ...(input.browserSandboxOff ? ["T3CODE_SERVER_BROWSER_SANDBOX=0"] : []), ...(input.isSandbox ? ["IS_SANDBOX=1"] : [])];
  return [
    "IFS= read -r DOOR_LOGIN || true",
    "set -u",
    `V=${quote(input.version)}; RT=${quote(runtime)}; PORT=${input.port}; DIR=${quote(input.projectDir)}`,
    `echo "__who $(id -un) uid=$(id -u) home=$HOME"`,
    "T0=$(date +%s%N)",
    `if [ -x "$RT/t3" ] && [ "$(cat "$RT/.install-complete" 2>/dev/null)" = "$V" ]; then echo "__install warm"; else`,
    `  case "$(uname -s) $(uname -m)" in "Linux x86_64") K=linux-x64 ;; "Linux aarch64") K=linux-arm64 ;; *) echo "__install failed no archive for $(uname -s) $(uname -m)"; exit 3 ;; esac`,
    `  A="t3-$V-$K.tar.gz"; B="https://github.com/pingdotgg/t3code/releases/download/v$V"; S="/root/.t3/runtime/versions/.$V.staging.$$"; rm -rf "$S"; mkdir -p "$S"`,
    `  curl -fsSL --connect-timeout 30 --max-time 30 "$B/SHA256SUMS" -o "$S/SHA256SUMS" && curl -fsSL --connect-timeout 30 --max-time 240 "$B/$A" -o "$S/$A" || { echo "__install failed download"; exit 3; }`,
    `  BYTES=$(stat -c %s "$S/$A"); WANT="$(grep " \\*\\{0,1\\}$A$" "$S/SHA256SUMS" | cut -d' ' -f1)"; GOT="$(sha256sum < "$S/$A" | cut -d' ' -f1)"`,
    `  [ -n "$WANT" ] && [ "$WANT" = "$GOT" ] || { echo "__install failed checksum"; exit 3; }`,
    `  tar -xzf "$S/$A" -C "$S" --strip-components=1 && rm -f "$S/$A" "$S/SHA256SUMS" && "$S/t3" --version >/dev/null 2>&1 || { echo "__install failed unpack"; exit 3; }`,
    `  printf '%s\\n' "$V" > "$S/.install-complete"; rm -rf "$RT"; mv "$S" "$RT"; echo "__install cold $BYTES bytes $(( ($(date +%s%N) - T0) / 1000000 )) ms"`,
    "fi",
    "T1=$(date +%s%N)",
    // Already serving on this disk? T3 keeps its own record of the running server.
    `RUNNING=""; if [ -f /root/.t3/userdata/server-runtime.json ]; then RPID=$(node -e 'try{const r=JSON.parse(require("fs").readFileSync("/root/.t3/userdata/server-runtime.json","utf8"));console.log((r.pid||"")+" "+(r.port||""))}catch{}' 2>/dev/null); set -- $RPID; if [ -n "\${1:-}" ] && kill -0 "$1" 2>/dev/null && [ "\${2:-}" = "$PORT" ]; then RUNNING="$1"; fi; fi`,
    `if [ -n "$RUNNING" ] && [ "$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:$PORT/")" = "200" ]; then echo "__server reused pid $RUNNING"; else`,
    `  mkdir -p /root/.t3/door-a; cd "$DIR" || { echo "__server failed no project directory $DIR"; exit 4; }`,
    // A fork's disk carries its source's whole ~/.t3 (decision fork-open-for-host). railway_open, run on the fork
    // BEFORE this script, removes the carried environment-id (once, when no host's server runs there) and writes its
    // own mark, /root/.t3/rlocal-opened-for, with the sandbox's id. What is left to do here is the carried turns:
    // T3's state without an identity is a carried state being started for the first time, so T3 is told not to
    // continue the runs that were in flight when the disk was copied (its own setting, read at startup; its recovery
    // then cancels them itself, "Server restarted", and starts nothing). The setting is put back once that has
    // happened, so the fork keeps T3's own continuation after a real server update.
    `  CARRIED=no; SETTINGS=/root/.t3/userdata/settings.json; OPENED_FOR=$(cat /root/.t3/rlocal-opened-for 2>/dev/null)`,
    // (settle: false leaves all of this to the product: the daemon's own settle of a copy, 9950aa0.)
    input.settle === false ? `  echo "__carried not judged by the door (its own settle is off)"` : `  if [ ! -f /root/.t3/userdata/environment-id ] && [ -f /root/.t3/userdata/statev2.sqlite ]; then CARRIED=yes; fi`,
    `  if [ "$CARRIED" = yes ]; then`,
    `    INFLIGHT=$(node --disable-warning=ExperimentalWarning -e 'const {DatabaseSync}=require("node:sqlite");try{const d=new DatabaseSync("/root/.t3/userdata/statev2.sqlite",{readOnly:true});console.log(d.prepare("select count(*) c from orchestration_v2_projection_runs where completed_at is null").get().c)}catch(e){console.log("unreadable")}' 2>/dev/null | tail -n 1)`,
    `    cp -p "$SETTINGS" /root/.t3/door-a/settings.before 2>/dev/null || rm -f /root/.t3/door-a/settings.before`,
    `    node -e 'const fs=require("fs");const f=process.argv[1];let j={};try{j=JSON.parse(fs.readFileSync(f,"utf8"))}catch{};j.continueThreadsAfterServerUpdate=false;for(const k of Object.keys(j.projectSettingsOverrides||{}))if(j.projectSettingsOverrides[k]&&typeof j.projectSettingsOverrides[k]==="object")j.projectSettingsOverrides[k].continueThreadsAfterServerUpdate=false;fs.mkdirSync(require("path").dirname(f),{recursive:true});fs.writeFileSync(f,JSON.stringify(j,null,2)+"\\n")' "$SETTINGS"`,
    `    echo "__carried yes: T3's state is here with no environment-id (railway_open's mark says opened for '$OPENED_FOR'); runs in flight in the carried state: $INFLIGHT"`,
    input.settle === false ? `  fi` : `  else echo "__carried no"; fi`,
    // A login shell, so the server (and the agent it starts) has the PATH a person's shell has there: node, claude.
    `  if [ -n "$DOOR_LOGIN" ]; then export CLAUDE_CODE_OAUTH_TOKEN="$DOOR_LOGIN"; fi`,
    `  export ${env.join(" ")}`,
    `  setsid nohup bash -lc ${quote(`exec "${runtime}/t3" serve --host 127.0.0.1 --port ${input.port} --base-dir /root/.t3 ${quote(input.projectDir)}`)} >>/root/.t3/door-a/server.log 2>&1 < /dev/null &`,
    `  SPID=$!; N=0; until [ "$(curl -s -o /dev/null -m 3 -w '%{http_code}' "http://127.0.0.1:$PORT/")" = "200" ]; do N=$((N+1)); if [ $N -gt 120 ] || ! kill -0 $SPID 2>/dev/null; then echo "__server failed $(tail -n 5 /root/.t3/door-a/server.log | tr '\\n' '|' | cut -c1-600)"; exit 4; fi; sleep 0.5; done`,
    `  RUNNING=$SPID; echo "__server started pid $SPID $(( ($(date +%s%N) - T1) / 1000000 )) ms"`,
    `  if [ "$CARRIED" = yes ]; then`,
    `    N=0; LEFT=x; while [ $N -lt 30 ]; do LEFT=$(node --disable-warning=ExperimentalWarning -e 'const {DatabaseSync}=require("node:sqlite");try{const d=new DatabaseSync("/root/.t3/userdata/statev2.sqlite",{readOnly:true});console.log(d.prepare("select count(*) c from orchestration_v2_projection_runs where completed_at is null").get().c)}catch(e){console.log("x")}' 2>/dev/null | tail -n 1); [ "$LEFT" = 0 ] && break; N=$((N+1)); sleep 1; done`,
    `    sleep 5; RUNS=$(node --disable-warning=ExperimentalWarning -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/root/.t3/userdata/statev2.sqlite",{readOnly:true});console.log(JSON.stringify(d.prepare("select status,requested_at,completed_at from orchestration_v2_projection_runs order by requested_at").all()))' 2>/dev/null | tail -n 1)`,
    `    if [ -f /root/.t3/door-a/settings.before ]; then cp -p /root/.t3/door-a/settings.before "$SETTINGS"; else node -e 'const fs=require("fs");const f=process.argv[1];let j={};try{j=JSON.parse(fs.readFileSync(f,"utf8"))}catch{};delete j.continueThreadsAfterServerUpdate;fs.writeFileSync(f,JSON.stringify(j,null,2)+"\\n")' "$SETTINGS"; fi`,
    `    echo "__settled new identity $(cat /root/.t3/userdata/environment-id 2>/dev/null); runs still in flight after T3's own recovery: $LEFT; runs now: $RUNS"`,
    `  fi`,
    "fi",
    "unset DOOR_LOGIN CLAUDE_CODE_OAUTH_TOKEN",
    // The names after "claude" are processes that live under T3's server for as long as it does (its launcher and
    // resource monitor) or for as long as an agent session is kept (Claude Code's watchdog shell and the railway MCP
    // server it starts): measured, registered with only "claude" the daemon counts them as commands in the agent's
    // shell and reports work with no turn in flight.
    // Lifetime (design 4.6): the daemon is told which process is the host's server, so commands in the agent's shell
    // and agent processes that burn CPU count as work; and the keeper turns "a turn is in flight" into a renewed hold.
    input.register === "none" ? `echo "__registered not by the door (left to railway_open)"` : `echo "__registered $(cd "$DIR" && node --experimental-strip-types --disable-warning=ExperimentalWarning --input-type=module -e 'const { requestServer } = await import("/opt/rlocal/src/apply-client.ts"); const a = await requestServer(process.cwd() + "/.railway/local", "/host", { pid: Number(process.argv[1]), providers: ${providers} }, "door-a-host-" + Date.now()); console.log(JSON.stringify(a?.reply?.host ?? null));' "$RUNNING" 2>&1 | tail -n 1)"`,

    `mkdir -p /root/.t3/door-a; cat > /root/.t3/door-a/keeper.mjs <<'DOOR_A_KEEPER'\n${readFileSync(join(REPO, "test", "door-a", "keeper.mjs"), "utf8")}\nDOOR_A_KEEPER`,
    input.keeper === false ? `KPID=$(cat /root/.t3/door-a/keeper.pid 2>/dev/null); if [ -n "$KPID" ] && grep -q keeper.mjs /proc/$KPID/cmdline 2>/dev/null; then kill "$KPID"; fi; echo "__keeper off (not started; one found running was stopped)"` : `KPID=$(cat /root/.t3/door-a/keeper.pid 2>/dev/null); if [ -n "$KPID" ] && kill -0 "$KPID" 2>/dev/null && grep -q keeper.mjs /proc/$KPID/cmdline 2>/dev/null; then echo "__keeper running pid $KPID"; else setsid nohup node --experimental-strip-types --disable-warning=ExperimentalWarning /root/.t3/door-a/keeper.mjs "$DIR" /root/.t3 >>/root/.t3/door-a/keeper.out 2>&1 < /dev/null & echo $! > /root/.t3/door-a/keeper.pid; echo "__keeper started pid $(cat /root/.t3/door-a/keeper.pid)"; fi`,
    // Whether the server process has a login in its environment: a count, never the value.
    `echo "__login $(tr '\\0' '\\n' < /proc/$RUNNING/environ 2>/dev/null | grep -c '^CLAUDE_CODE_OAUTH_TOKEN=.') in-server-env; cli: $(cd "$DIR" && bash -lc 'claude auth status 2>/dev/null' | tr -d '\\n ' | cut -c1-160)"`,
    // What the server's own environment has of the two variables root needs (names and values; neither is a secret).
    `echo "__env $(tr '\\0' '\\n' < /proc/$RUNNING/environ 2>/dev/null | grep -E '^(IS_SANDBOX|T3CODE_SERVER_BROWSER_SANDBOX)=' | tr '\\n' ' ')"`,
    `echo "__environment $(cat /root/.t3/userdata/environment-id 2>/dev/null)"`,
    `echo "__mem $(free -m | awk '/^Mem:/ {print $2" total "$7" available"}') cpus $(nproc)"`,
    "echo __host_done",
  ].join("\n");
}

export interface HostStarted {
  ok: boolean;
  who: string;
  install: string;
  server: string;
  loginStatus: string;
  environmentId: string;
  memory: string;
  loginGiven: boolean;
  registered: string;
  keeper: string;
  carried: string;
  settled: string;
  refusals: number;
  ms: number;
  raw: string;
}

export const loginAvailable = (): boolean => existsSync(TOKEN_FILE) && statSync(TOKEN_FILE).size > 0;

export async function startHost(state: DoorState, options: { keeper?: boolean; settle?: boolean; sandboxId?: string; port?: number; browserSandboxOff?: boolean; isSandbox?: boolean; withLogin?: boolean; register?: "wide" | "claude" | "none" } = {}): Promise<HostStarted> {
  const version = state.host?.version ?? localT3Version();
  const port = options.port ?? state.host?.remotePort ?? 3773;
  const login = options.withLogin !== false && loginAvailable() ? readFileSync(TOKEN_FILE, "utf8").trim().split("\n")[0]!.trim() : "";
  const script = hostScript({ version, port, projectDir: `/work/${state.slug}`, browserSandboxOff: options.browserSandboxOff ?? true, isSandbox: options.isSandbox ?? true, keeper: options.keeper, settle: options.settle, register: options.register ?? "claude" });
  // bash reads its script from standard input a line at a time, so the script's first line (`read`) takes the line
  // after it: that line is the login, and it is in no command line and no file.
  const [first, ...rest] = script.split("\n");
  const ran = await sshScript(state, `${first}\n${login}\n${rest.join("\n")}\n`, { sandboxId: options.sandboxId, timeoutMs: 420_000 });
  const said = (step: string): string => new RegExp(`^__${step} ?(.*)$`, "m").exec(ran.stdout)?.[1]?.trim() ?? "";
  const scrub = (text: string): string => (login ? text.replaceAll(login, "<login>") : text);
  return { ok: ran.stdout.includes("__host_done") && /^(started|reused)/.test(said("server")), who: said("who"), install: said("install"), server: said("server"), loginStatus: said("login"), environmentId: said("environment"), memory: said("mem"), registered: said("registered"), keeper: said("keeper"), carried: said("carried"), settled: said("settled"), loginGiven: login !== "", refusals: ran.refusals, ms: ran.ms, raw: scrub(`${ran.stdout}\n${ran.stderr}`).slice(-3000) };
}

/** A one-time pairing credential made by the server's own CLI in the sandbox (`t3 auth pairing create`, what T3's launcher runs after a launch). */
export async function createPairing(state: DoorState, label: string, sandboxId = state.sandbox!.id): Promise<{ credential: string; expiresAt: string; ms: number }> {
  const version = state.host?.version ?? localT3Version();
  const ran = await sshScript(state, `"${hostBin(version)}" auth pairing create --base-dir /root/.t3 --ttl 30m --label ${quote(label)} --json\n`, { sandboxId, timeoutMs: 60_000 });
  const parsed = JSON.parse(ran.stdout.slice(ran.stdout.indexOf("{"))) as { credential: string; expiresAt: string };
  return { credential: parsed.credential, expiresAt: parsed.expiresAt, ms: ran.ms };
}

/** The pairing URL of a forwarded server, and the app link that carries it (read in the app's bundle: `t3code://pair?pairingUrl=`). */
export const pairUrl = (localPort: number, credential: string): string => `http://127.0.0.1:${localPort}/pair#token=${credential}`;
export const appLink = (pairingUrl: string): string => `t3code://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`;

export function writeSecret(file: string, text: string): void {
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
}

// ---- threads on the server in the sandbox --------------------------------------------------------------------------------

export interface Step {
  ordinal: number;
  type: string;
  at: number;
  kind: string;
  tool: string;
  input: any;
  output: string;
  status?: string;
}

/** The sandbox's T3 CLI, on its own data directory, through the client's exec. */
export async function t3In(state: DoorState, args: string[], timeoutMs = 60_000, sandboxId = state.sandbox!.id): Promise<{ status: number; stdout: string }> {
  const version = state.host?.version ?? localT3Version();
  const ran = await execInSandbox(state, `cd /work/${state.slug} && ${quote(hostBin(version))} ${args.map(quote).join(" ")} 2>&1`, timeoutMs, sandboxId);
  return { status: ran.status, stdout: ran.output };
}

const firstJson = (text: string): any => {
  const at = text.indexOf("{");
  if (at === -1) return undefined;
  try {
    return JSON.parse(text.slice(at));
  } catch {
    return undefined;
  }
};

export async function threadStart(state: DoorState, model: string, prompt: string, sandboxId = state.sandbox!.id): Promise<{ threadId: string; raw: string }> {
  const ran = await t3In(state, ["thread", "start", "--base-dir", "/root/.t3", "--provider", "claudeAgent", "--model", model, "--json", `/work/${state.slug}`, prompt], 90_000, sandboxId);
  return { threadId: String(firstJson(ran.stdout)?.threadId ?? ""), raw: ran.stdout.slice(0, 600) };
}
export async function threadSend(state: DoorState, threadId: string, prompt: string, sandboxId = state.sandbox!.id): Promise<{ ok: boolean; raw: string }> {
  const ran = await t3In(state, ["thread", "send", "--base-dir", "/root/.t3", threadId, prompt], 90_000, sandboxId);
  return { ok: ran.status === 0, raw: ran.stdout.slice(0, 600) };
}
export async function threadShow(state: DoorState, threadId: string, sandboxId = state.sandbox!.id): Promise<any | undefined> {
  const ran = await t3In(state, ["thread", "show", "--base-dir", "/root/.t3", "--json", "--messages", "200", threadId], 60_000, sandboxId);
  return ran.status === 0 ? firstJson(ran.stdout) : undefined;
}
export const threadIdle = (shown: any): boolean => {
  const thread = shown?.thread;
  return Boolean(thread) && (thread.pendingRequestCount > 0 || (thread.activeRunId === null && thread.status !== "running" && thread.status !== "queued" && thread.status !== "starting"));
};

/** Waits for the running turn to end, asking the server in the sandbox every few seconds. */
export async function threadSettle(state: DoorState, threadId: string, minutes: number, sandboxId = state.sandbox!.id, during?: (shown: any) => Promise<void>): Promise<{ settled: boolean; seconds: number; shown: any }> {
  const began = Date.now();
  let shown: any;
  while (Date.now() - began < minutes * 60_000) {
    shown = (await threadShow(state, threadId, sandboxId)) ?? shown;
    if (during && shown) await during(shown).catch(() => {});
    if (threadIdle(shown)) return { settled: true, seconds: Math.round((Date.now() - began) / 1000), shown };
    await sleep(2500);
  }
  return { settled: false, seconds: Math.round((Date.now() - began) / 1000), shown };
}
export const repliesOf = (shown: any): string[] => (shown?.messages ?? []).filter((message: any) => message.role === "assistant").map((message: any) => String(message.text ?? ""));

/**
 * The thread's steps, read from the server's own database in the sandbox with node's sqlite (the image has no
 * sqlite3 command): the same rows test/loops/lib.ts reads on this machine, shaped the same way. Long fields are cut.
 */
export async function threadSteps(state: DoorState, threadId: string, afterOrdinal = -1, sandboxId = state.sandbox!.id): Promise<Step[]> {
  const script = `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync("/root/.t3/userdata/statev2.sqlite", { readOnly: true }); const cut = (v, n) => { const s = typeof v === "string" ? v : JSON.stringify(v ?? ""); return s.length > n ? s.slice(0, n) + "…[cut " + (s.length - n) + "]" : s; }; const rows = db.prepare("select ordinal, type, updated_at, payload_json from orchestration_v2_projection_turn_items where thread_id = ? and ordinal > ? and type not in ('user_message','assistant_message','reasoning') order by ordinal").all(process.argv[1], Number(process.argv[2])); const out = rows.map(r => { const i = JSON.parse(r.payload_json); const base = { ordinal: r.ordinal, type: r.type, at: Date.parse(r.updated_at) || 0 }; if (r.type === "command_execution") return { ...base, kind: "shell", tool: "shell", input: cut(i.command ?? i.input?.command ?? i.input ?? "", 6000), output: cut(i.aggregatedOutput ?? i.output ?? "", 8000) }; if (r.type !== "dynamic_tool") return { ...base, kind: r.type, tool: String(i.toolName ?? i.title ?? r.type), input: cut(i.input ?? i.changes ?? i.path ?? i, 6000), output: cut(i.output ?? i.status ?? "", 6000), status: i.status }; let output = ""; const first = i.output?.result?.content?.[0]?.text; if (typeof first === "string") { try { let p = JSON.parse(first); if (typeof p.content === "string") { try { p = JSON.parse(p.content); } catch { p = { summary: p.content }; } } output = typeof p.summary === "string" ? p.summary : first; } catch { output = first; } } else output = JSON.stringify(i.output ?? ""); return { ...base, kind: "tool", tool: String(i.toolName ?? "").replace("mcp__railway-dev__", ""), input: i.input, output: cut(output, 12000), status: i.status }; }); process.stdout.write("__steps " + Buffer.from(JSON.stringify(out)).toString("base64") + "\\n");`;
  const ran = await execInSandbox(state, `node --disable-warning=ExperimentalWarning -e ${quote(script)} ${quote(threadId)} ${afterOrdinal} 2>&1 | tail -n 3`, 60_000, sandboxId);
  const encoded = /^__steps (\S+)$/m.exec(ran.output)?.[1];
  if (!encoded) return [];
  return JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as Step[];
}
export const inputText = (step: Step): string => (typeof step.input === "string" ? step.input : JSON.stringify(step.input ?? {}));

// ---- cleanup ---------------------------------------------------------------------------------------------------------------

/** Destroys by id, waits until the platform no longer lists them, and deletes the teardown capture each leaves. */
export async function destroyAll(state: DoorState, ids = state.created): Promise<{ left: string[]; captures: string[] }> {
  const { destroySandbox, liveSandboxes, deleteTemplate, listCaptures } = await import("../../src/raildev.ts");
  const environment = state.environmentId!;
  let left = [...new Set(ids)];
  for (let attempt = 0; attempt < 60 && left.length; attempt += 1) {
    const listed = await liveSandboxes(environment).catch(() => undefined);
    if (listed) {
      const live = new Set(listed.map(sandbox => sandbox.id));
      left = left.filter(id => live.has(id));
      if (!left.length) break;
    }
    if (attempt % 5 === 0) for (const id of left) await destroySandbox(id, environment).catch(() => {});
    await sleep(4000);
  }
  // A capture is made by the platform as the sandbox goes: it can appear a little after the sandbox leaves the list.
  await sleep(6000);
  for (const id of ids) await deleteTemplate(environment, `teardown.${id}`).catch(() => {});
  const captures = (await listCaptures(environment).catch(() => [])).filter(row => ids.some(id => row.key === `teardown.${id}` || row.sourceSandboxId === id)).map(row => row.key);
  return { left, captures };
}

export const killPid = (pid: number | undefined, signal: NodeJS.Signals = "SIGTERM"): boolean => {
  if (!pid) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
};
export const alive = (pid: number | undefined): boolean => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
