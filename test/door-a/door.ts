// The door process: a STAND-IN for `rlocal sandbox open`, which the product does not have (mcp/open.ts says so in
// its header, and no file under src/ or mcp/ holds a forward). Design 6.1, steps 1 to 5, in one process on the
// person's machine that stays up for as long as the door is open:
//
//   1. prepares the sandbox                 the product's own railway_open, called in process (one exec)
//   2. starts or reuses T3's server there   over SSH, as root, in /work/<project> (lib.ts hostScript)
//   3. holds the door open                  `ssh -N -L` to that server, restarted if it drops; and this process is the
//                                           client attached to the sandbox's daemon (the relay for the tools from inside)
//   4. adds the environment to the host     creates a pairing with the server's own CLI and writes the app link
//                                           (t3code://pair?pairingUrl=…) to a file; with --launch it hands the link to
//                                           the desktop app, which asks one question
//   5. configures the agent's tools         railway_open registers railway-dev with Claude Code there; this stand-in
//                                           adds the agent's permission settings and the project in T3
//
// It reports each stage as it happens, in the design's words. When it exits (SIGTERM, or killed) the forward goes
// and the relay goes; nothing in the sandbox is touched.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/door-a/door.ts --label gate [--sandbox <id> --name <name>] [--note "…"]
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KEEP_OFF_THE_CLI, aimAtRaildev, appLink, createPairing, ensureSshKey, evidenceDir, execInSandbox, flag, freePort, holdForward, hostBin, httpStatus, loadState, option, pairUrl, quote, saveState, sleep, sshScript, startHost, writeSecret } from "./lib.ts";
import type { ChildProcess } from "node:child_process";
import { createServer } from "node:net";

process.env.T3_RECORD = "0";
const label = option("--label", "gate");
const state = loadState(label);
const sandboxId = option("--sandbox", state.sandbox!.id);
const sandboxName = option("--name", sandboxId === state.sandbox!.id ? state.sandbox!.name : sandboxId.slice(0, 8));
const key = sandboxId === state.sandbox!.id ? "base" : sandboxName;
const log = join(evidenceDir(state), `door-${key}.log`);
const began = Date.now();
const stages: Array<{ stage: string; ms: number; detail: string }> = [];
let mark = Date.now();
const say = (text: string): void => {
  const line = `[${new Date().toISOString().slice(11, 19)}Z +${((Date.now() - began) / 1000).toFixed(1)}s] ${text}`;
  console.log(line);
  appendFileSync(log, `${line}\n`);
};
const done = (stage: string, detail: string): void => {
  stages.push({ stage, ms: Date.now() - mark, detail });
  say(`${stage}: ${detail} (${((Date.now() - mark) / 1000).toFixed(1)} s)`);
  mark = Date.now();
};

await aimAtRaildev();
const copy = state.copy!;
Object.assign(process.env, { RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILWAY_PROJECT: state.projectId, RLOCAL_RAILWAY_ENVIRONMENT: state.environmentId, RAILWAY_MCP_CWD: copy.project, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: option("--fork-idle", "90"), RAILWAY_MCP_SKILL: "0", RAILWAY_MCP_WORKSPACE: "1", RLOCAL_WORKSPACE: "1", RAILWAY_MCP_TRACE: join(evidenceDir(state), `door-${key}.mcp-trace.jsonl`) });
const server = await import("../../mcp/server.ts");
const words = (result: any): string => (result.content ?? []).map((part: any) => part.text).join("\n");

let forward: ChildProcess | undefined;
let closing = false;
let forwardRestarts = 0;
const close = (why: string): void => {
  if (closing) return;
  closing = true;
  say(`closing: ${why}. The forward and the relay go; the sandbox, its server and any turn in flight are not touched.`);
  forward?.kill("SIGTERM");
  try {
    server.relayOf(sandboxId)?.stop();
  } catch {
    // Not attached.
  }
  setTimeout(() => process.exit(0), 300);
};
process.on("SIGTERM", () => close("SIGTERM"));
process.on("SIGINT", () => close("SIGINT"));

try {
  // 1. Prepare: the product's tool.
  say("preparing the sandbox");
  const opened = words(await server.callTool("railway_open", { ...(sandboxId === state.sandbox!.id ? {} : { sandbox: sandboxId }), note: option("--note", "The person asked to open this sandbox in T3 Code and carry on there.") }));
  writeFileSync(join(evidenceDir(state), `door-${key}.railway_open.txt`), opened);
  const prepared = /is prepared to be opened as a remote environment/.test(opened);
  done("prepared", prepared ? `${opened.split("\n")[0]!.slice(0, 160)}` : `NOT prepared: ${opened.slice(0, 600)}`);
  if (!prepared) throw new Error("railway_open did not prepare the sandbox");
  const relay = server.relayOf(sandboxId);
  const attached = relay ? await Promise.race([relay.attached, sleep(30_000).then(() => false)]) : false;
  done("attached", attached ? "this process is the client attached to the sandbox's daemon (the relay answers the tools from inside)" : `NOT attached (${relay ? "the daemon did not answer on the held stream in 30 s" : "railway_open started no relay"})`);

  // 5 (the part the tool does not do): the agent's own permission settings there, with the door-B harness's denials.
  const settings = JSON.stringify({ permissions: { allow: ["mcp__railway-dev", "Bash", "Edit", "Write", "Read", "Glob", "Grep"], deny: ["Artifact", "WebFetch", "WebSearch", ...KEEP_OFF_THE_CLI] }, enableAllProjectMcpServers: true });
  const wrote = await execInSandbox(state, `mkdir -p /root/.claude && printf '%s' ${quote(settings)} > /root/.claude/settings.json && echo __settings_ok`, 60_000, sandboxId);
  done("agent settings", /__settings_ok/.test(wrote.output) ? "/root/.claude/settings.json: the tools allowed, the web and the Railway CLI denied" : `NOT written: ${wrote.output.slice(-200)}`);

  // 2. The host's server.
  await ensureSshKey(state);
  say("starting the host's server (installing it first when this disk does not have it: 185 MB)");
  const register = option("--register", "claude") as "wide" | "claude" | "none";
  // --env-from-profile: the door sets neither IS_SANDBOX nor T3CODE_SERVER_BROWSER_SANDBOX; the server gets them from
  // the login profile that railway_open wrote (f1ab050), as T3's own launcher would. --no-keeper, --no-settle: the
  // stand-in's keeper and its own settle of a carried state are left out, to see the product do it alone.
  const fromProfile = flag("--env-from-profile");
  const host = await startHost(state, { sandboxId, register, keeper: !flag("--no-keeper"), settle: !flag("--no-settle"), ...(fromProfile ? { isSandbox: false, browserSandboxOff: false } : {}) });
  say(`the server's environment${fromProfile ? " (from the login profile, not from the door)" : ""}: ${/^__env (.*)$/m.exec(host.raw)?.[1]?.trim() || "neither variable"}`);
  writeFileSync(join(evidenceDir(state), `door-${key}.host.txt`), host.raw);
  done("host", host.ok ? `install ${host.install || "?"}; server ${host.server}; as ${host.who}; ${host.memory}; login ${host.loginStatus}; daemon told the host's server is ${host.registered}; keeper ${host.keeper}; ${host.refusals} refused SSH connection(s)` : `NOT started: ${host.raw.slice(-600)}`);
  if (host.carried) say(`carried state: ${host.carried}${host.settled ? ` | ${host.settled}` : ""}`);
  if (!host.ok) throw new Error("T3's server did not start in the sandbox");
  // --open-again: the product's railway_open once more, now that the host's server is up (it registers a running
  // server with the daemon itself, mcp/open.ts registerHost); what it says and what the daemon then counts.
  if (flag("--open-again")) {
    const again = words(await server.callTool("railway_open", { ...(sandboxId === state.sandbox!.id ? {} : { sandbox: sandboxId }), note: option("--note", "The person asked to open this sandbox in T3 Code and carry on there.") }));
    writeFileSync(join(evidenceDir(state), `door-${key}.railway_open.again.txt`), again);
    const asked = await execInSandbox(state, `cd /work/${state.slug} && node --experimental-strip-types --disable-warning=ExperimentalWarning --input-type=module -e 'const { requestServer } = await import("/opt/rlocal/src/apply-client.ts"); for (const r of ["/host", "/alive"]) { const a = await requestServer(process.cwd() + "/.railway/local", r, {}, "door-a-" + Date.now()); console.log("__" + r.slice(1) + " " + JSON.stringify(r === "/host" ? a?.reply?.host ?? null : a?.reply)); }' 2>&1 | tail -n 2`, 60_000, sandboxId);
    writeFileSync(join(evidenceDir(state), `door-${key}.after-open-again.txt`), asked.output);
    done("opened again", `${again.split("\n").filter(line => /host|server|register/i.test(line)).join(" | ").slice(0, 400) || again.split("\n")[0]!.slice(0, 200)} || daemon: ${asked.output.replace(/\s+/g, " ").slice(0, 400)}`);
  }
  const version = state.host!.version;
  const project = await sshScript(state, `cd /work/${state.slug} && "${hostBin(version)}" project add --base-dir /root/.t3 --title ${quote(state.slug!)} /work/${state.slug} 2>&1 | tail -n 2\n`, { sandboxId, timeoutMs: 60_000 });
  done("project", project.stdout.trim().split("\n").at(-1)?.slice(0, 200) ?? "");

  // 3. The forward.
  say("forwarding");
  const remotePort = state.host!.remotePort;
  // The local port is the product's rule (mcp/open.ts, built from gate 6d): a port belongs to the one sandbox it was
  // first opened for. The same sandbox reopened keeps its port (the app reconnects by itself); a copy (a fork, a
  // resume) never gets a port another sandbox had, since the app refuses the new link there while the dead entry
  // holds the address. The record is the machine's; ports this run's doors held before the rule are added first.
  const { chooseDoorPort, describeDoorPort, noteDoor, readDoorRecord, writeDoorRecord } = await import("../../mcp/open.ts");
  let record = readDoorRecord();
  for (const [name, earlier] of Object.entries(state.doors)) {
    if (!record[String(earlier.localPort)]) record = noteDoor(record, earlier.localPort, earlier.sandboxId, new Date(0).toISOString(), name);
  }
  const isFree = (port: number): Promise<boolean> => new Promise(resolve => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
  const chosen = await chooseDoorPort({ record, identity: sandboxId, isFree, freePort, asked: Number(option("--port", "0")) || undefined });
  const localPort = chosen.port;
  writeDoorRecord(noteDoor(record, localPort, sandboxId, new Date().toISOString(), sandboxName));
  say(describeDoorPort(chosen, key !== "base").slice(0, 300));
  const start = (): void => {
    forward = holdForward(state, localPort, remotePort, sandboxId);
    let stderr = "";
    forward.stderr!.on("data", chunk => (stderr += chunk));
    forward.on("exit", code => {
      if (closing) return;
      forwardRestarts += 1;
      say(`the forward ended (exit ${code}: ${stderr.trim().split("\n").at(-1)?.slice(0, 160) ?? ""}); starting it again (${forwardRestarts})`);
      setTimeout(start, Math.min(15_000, 1000 * forwardRestarts));
    });
  };
  start();
  let answered = 0;
  for (let attempt = 0; attempt < 60 && answered !== 200; attempt += 1) {
    await sleep(500);
    answered = await httpStatus(`http://127.0.0.1:${localPort}/`);
  }
  done("forward", answered === 200 ? `127.0.0.1:${localPort} answers HTTP 200 from the server in the sandbox (port ${remotePort} there)` : `NOT answering (HTTP ${answered})`);
  if (answered !== 200) throw new Error("the forward does not answer");

  // 4. The pairing and the link.
  say("pairing");
  const pairing = await createPairing(state, `rlocal door: ${sandboxName}`, sandboxId);
  const link = appLink(pairUrl(localPort, pairing.credential));
  const linkFile = join(state.dir, `door-${key}.link`);
  writeSecret(linkFile, link);
  done("pairing", `a one-time pairing made by the server's own CLI (expires ${pairing.expiresAt}); the app link is in a file of mode 600 outside the repository`);

  state.doors[key] = { pid: process.pid, localPort, remotePort, sandboxId, linkFile, log };
  saveState(state);
  writeFileSync(join(evidenceDir(state), `door-${key}.json`), `${JSON.stringify({ sandbox: sandboxName, sandboxId, pid: process.pid, localPort, remotePort, openedInMs: Date.now() - began, stages, host: { who: host.who, install: host.install, server: host.server, environmentId: host.environmentId, memory: host.memory, registered: host.registered, keeper: host.keeper, carried: host.carried, settled: host.settled, loginGiven: host.loginGiven, sshRefusals: host.refusals } }, null, 2)}\n`);
  say(`open: ${sandboxName} (${((Date.now() - began) / 1000).toFixed(1)} s from the ask). In T3 Code: one question, "Add the backend at http://127.0.0.1:${localPort}?", one click on Confirm.`);
} catch (error) {
  say(`FAILED: ${error instanceof Error ? error.message : String(error)}`);
  forward?.kill("SIGTERM");
  process.exit(1);
}

// The door stays open: the forward is held and this process answers the tools from inside. A line every minute says so.
setInterval(() => {
  const relay = server.relayOf(sandboxId);
  say(`holding: forward pid ${forward?.pid ?? "none"} (restarted ${forwardRestarts}×), ${relay?.answered() ?? 0} tool call(s) from inside answered`);
}, 60_000);
