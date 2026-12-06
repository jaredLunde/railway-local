// railway_open (docs/design/workspace.md 6.1; evidence: docs/design/t3-remote-spike.md): what the tool does itself
// to make a sandbox openable as a remote environment of the host, and the words for what is left to the person.
//
// Done here, in ONE exec in the sandbox, idempotently:
//   1. the `/root/.profile` guard the stock image needs (T3's launcher runs `sh -l`; the image's .profile is bash-only);
//   2. this MCP server made startable in the sandbox (its one dependency installed beside it) and registered with the
//      agent CLI there, pointed at the sandbox as its home;
//   3. the hand-over note the agent in the sandbox is shown by its first railway_status;
//   4. a look at whether the host's server is already on the disk (a warm open) and which agent CLIs the login shell finds;
//   5. whether the host's server is running now: when it is, the caller registers its pid with the sandbox's daemon
//      (`POST /host { pid, providers: ["claude"] }`), so an agent working under it counts as work in hand
//      (docs/speed/loop.md, lifetime).
// NOT done here, and said in the result: starting the host's server (T3's own launcher does that when the person adds
// the environment; it is the app's script, not ours to copy), holding the port forward, and adding the environment to
// the desktop app (T3 has no command for it). Pure but for nothing: the script, its parser, the words.

const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

export const PROFILE_GUARD = '[ -n "${BASH_VERSION:-}" ] || return 0';
export const HANDOVER_PATH = "/work/.rlocal/handover.md";
const TOOL_DIR = "/opt/rlocal";
/** Where the host's server (T3's) writes its own pid and port when it runs (seen in test/door-a/lib.ts's launcher). */
export const HOST_RUNTIME = "/root/.t3/userdata/server-runtime.json";

export interface OpenTarget {
  sandboxId: string;
  environmentId: string;
  name?: string;
  /** The workspace inside: /work/<project>. */
  projectDir: string;
}

/** The MCP server's entry in the agent CLI's configuration inside the sandbox: this same server, at home there. */
export function insideServerConfig(target: OpenTarget): { command: string; args: string[]; env: Record<string, string> } {
  return {
    command: "node",
    args: ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", `${TOOL_DIR}/mcp/server.ts`],
    env: { RAILWAY_MCP_WORKSPACE: "1", RAILWAY_MCP_INSIDE: target.sandboxId, ...(target.name ? { RAILWAY_MCP_SANDBOX_NAME: target.name } : {}), RAILWAY_MCP_CWD: target.projectDir },
  };
}

/** The one script. Every step prints a line `__<step> <outcome>`; a step that fails says so and the rest still run. */
export function prepareScript(target: OpenTarget, note: string): string {
  const config = JSON.stringify(insideServerConfig(target));
  return [
    // 1. The guard: first line of /root/.profile, once.
    `P=/root/.profile; G=${quote(PROFILE_GUARD)}`,
    `if [ ! -f "$P" ]; then echo "__guard absent-profile"; elif [ "$(head -n 1 "$P")" = "$G" ]; then echo "__guard present"; else { printf '%s\\n' "$G"; cat "$P"; } > "$P.rlocal" && mv "$P.rlocal" "$P" && echo "__guard added" || echo "__guard failed"; fi`,
    // The check T3's own documentation gives: a login sh that finds the agent CLIs.
    `echo "__agents $(sh -lc 'for a in claude codex; do command -v $a >/dev/null 2>&1 && printf "%s " $a; done' 2>/dev/null)"`,
    `sh -lc true >/dev/null 2>&1 && echo "__login ok" || echo "__login failed"`,
    // 2. The server's one dependency, beside it; then registered with the agent CLI for every project of this user.
    `if [ -d ${TOOL_DIR}/node_modules/@modelcontextprotocol/sdk ]; then echo "__deps present"; else (cd ${TOOL_DIR} && npm install --omit=dev --no-audit --no-fund --silent >/dev/null 2>&1) && echo "__deps installed" || echo "__deps failed"; fi`,
    `(cd ${TOOL_DIR} && RAILWAY_MCP_WORKSPACE=1 node --experimental-strip-types --disable-warning=ExperimentalWarning --input-type=module -e 'await import("./mcp/server.ts"); process.stdout.write("__server loads\\n"); process.exit(0)' 2>/dev/null) || echo "__server fails"`,
    `if command -v claude >/dev/null 2>&1; then claude mcp remove --scope user railway-dev >/dev/null 2>&1; claude mcp add-json --scope user railway-dev ${quote(config)} >/dev/null 2>&1 && echo "__registered claude" || echo "__registered failed"; else echo "__registered no-claude"; fi`,
    // 3. The hand-over note, outside the repository.
    `mkdir -p ${quote(HANDOVER_PATH.slice(0, HANDOVER_PATH.lastIndexOf("/")))} && printf '%s' ${quote(note)} > ${HANDOVER_PATH} && echo "__note written" || echo "__note failed"`,
    // 4. Is the host's server already on this disk?
    `if ls /root/.t3/runtime/versions/*/ >/dev/null 2>&1; then echo "__host warm"; else echo "__host cold"; fi`,
    // 5. Is the host's server running now? Its own runtime file names its pid; a pid that is not alive is not running.
    `SP=$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(${JSON.stringify(HOST_RUNTIME)},"utf8"));if(r.pid>0)console.log(r.pid)}catch{}' 2>/dev/null); if [ -n "$SP" ] && kill -0 "$SP" 2>/dev/null; then echo "__serving $SP"; else echo "__serving none"; fi`,
    `[ -d ${quote(target.projectDir)}/.git ] && echo "__repo yes" || echo "__repo no"`,
    "echo __open_done",
  ].join("\n");
}

export interface Prepared {
  guard: string;
  agents: string[];
  login: boolean;
  deps: string;
  serverLoads: boolean;
  registered: string;
  note: boolean;
  warm: boolean;
  repo: boolean;
  /** The pid of the host's server when it is running in the sandbox now. */
  serving?: number;
}

/** What became of registering the host's server with the sandbox's daemon (`POST /host`), for the sandbox's lifetime. */
/** What the daemon is told runs the agent under the host's server (the daemon's rule, 9401bfa: this name only). */
export const HOST_PROVIDERS = ["claude"];

/**
 * Registers the host's server found running with the sandbox's daemon. `ask` is one request to that daemon. Never
 * throws: what became of it is the return value, and the result says it.
 */
export async function registerHost(prepared: Prepared, ask: ((route: string, body: Record<string, unknown>) => Promise<unknown>) | undefined): Promise<HostRegistered> {
  if (prepared.serving === undefined) return undefined;
  if (!ask) return { failed: "no daemon to ask" };
  return ask("/host", { pid: prepared.serving, providers: HOST_PROVIDERS }).then(
    reply => {
      const host = (reply as { host?: { pid: number; providers: string[] } } | undefined)?.host;
      return host ? { pid: host.pid, providers: host.providers } : { failed: "the daemon did not find that process" };
    },
    error => ({ failed: String(error instanceof Error ? error.message : error).split("\n")[0]!.slice(0, 160) }),
  );
}

export type HostRegistered = { pid: number; providers: string[] } | { failed: string } | undefined;

/**
 * The line about the sandbox's lifetime while an agent works inside: the daemon counts commands in the agent's shell
 * and an agent using CPU as work in hand only for a host's server it has been told of. Pure.
 */
export function describeHostRegistration(prepared: Prepared, registered: HostRegistered): string {
  if (registered && "pid" in registered) return `  done  the host's server (pid ${registered.pid}) is registered with this sandbox's daemon: commands in the agent's shell and ${registered.providers.length ? registered.providers.join(" and ") : "agent"} processes at work under it count as work in hand, so the sandbox does not idle out under a working agent.`;
  if (prepared.serving !== undefined) return `  NOT DONE  the host's server is running (pid ${prepared.serving}) but could not be registered with this sandbox's daemon (${registered && "failed" in registered ? registered.failed : "no daemon to ask"}): an agent working inside does not count as work in hand, and the sandbox can idle out under it. Call railway_open again.`;
  return "  NOT DONE  the host's server is not running in the sandbox yet, so there was nothing to register with the sandbox's daemon: until it is, an agent working inside does not count as work in hand and the sandbox can idle out under it. Call railway_open again once the environment has been added in the host (it registers the server then); it changes nothing else.";
}

/** The script's lines, read back. Undefined when the script did not reach its end. Pure. */
export function parsePrepared(output: string): Prepared | undefined {
  if (!output.includes("__open_done")) return undefined;
  const said = (step: string): string => new RegExp(`^__${step} ?(.*)$`, "m").exec(output)?.[1]?.trim() ?? "";
  return { guard: said("guard"), agents: said("agents").split(/\s+/).filter(Boolean), login: said("login") === "ok", deps: said("deps"), serverLoads: /^__server loads$/m.test(output), registered: said("registered"), note: said("note") === "written", warm: said("host") === "warm", repo: said("repo") === "yes", ...(/^\d+$/.test(said("serving")) ? { serving: Number(said("serving")) } : {}) };
}

/** The hand-over note (design 6.1, "arriving with context"): what was asked, what has been done, what runs, the last check. Pure. */
export function handoverNote(input: { sandbox: string; asked?: string; changes?: string; running?: string; check?: string; from: string; at: string }): string {
  return [
    `# Hand-over: sandbox ${input.sandbox}`,
    "",
    `Written ${input.at} by the thread that was working in this sandbox from ${input.from}. That thread keeps working; the conversation does not move, the work does: it is all in this sandbox.`,
    "",
    "## What the person asked for",
    input.asked?.trim() || "(the thread that opened this sandbox did not say)",
    "",
    "## What has been done",
    input.changes?.trim() || "(not read: this sandbox's git could not be asked when the note was written)",
    "",
    "## What is running",
    input.running?.trim() || "(not read)",
    "",
    "## Last check",
    input.check?.trim() || "No passing railway_check is on record.",
    "",
    "You are in the sandbox: edit the code here with your own file tools and shell. Reach any fork or other sandbox through the railway_* workspace tools, naming it. To ship, call railway_ship: this repository has no remote of its own.",
    "",
  ].join("\n");
}

/** Where a sandbox answers SSH. Only raildev's endpoint has been measured (the spike); nothing is claimed for another. */
export const SSH_ENDPOINT = { raildev: { host: "ssh.railway-develop.com", port: 2222 } } as const;

/** The result of railway_open: each stage as it came out, the exact target, and the steps that are the person's. Pure. */
export function describeOpen(target: OpenTarget, prepared: Prepared, took: { ms: number }, registered?: HostRegistered): string {
  const user = `sbx:${target.environmentId}:${target.sandboxId}`;
  const { host, port } = SSH_ENDPOINT.raildev;
  const alias = `sandbox-${target.name ?? target.sandboxId.slice(0, 8)}`;
  const who = target.name ? `${target.name} (${target.sandboxId.slice(0, 8)})` : target.sandboxId.slice(0, 8);
  const stage = (ok: boolean, good: string, bad: string): string => (ok ? `  done  ${good}` : `  NOT DONE  ${bad}`);
  const ready = prepared.guard !== "failed" && prepared.login;
  return [
    `Sandbox ${who} is ${ready ? "prepared to be opened" : "NOT ready to be opened"} as a remote environment (${(took.ms / 1000).toFixed(1)} s). Nothing was copied or converted: it is the same sandbox, code and data this thread works in, and this thread keeps working.`,
    "Prepared in the sandbox:",
    stage(prepared.guard === "present" || prepared.guard === "added", `login shell: the guard line is ${prepared.guard === "added" ? "now" : "already"} first in /root/.profile, and \`sh -l\` runs${prepared.agents.length ? `; it finds ${prepared.agents.join(" and ")}` : "; it finds NO agent CLI (claude, codex)"}`, `login shell: ${prepared.guard === "absent-profile" ? "there is no /root/.profile" : "the guard line could not be written"}${prepared.login ? "" : "; `sh -l` fails, so the host's launcher will too"}`),
    stage(prepared.serverLoads, `the railway tools for the agent inside: this server starts there (its dependency ${prepared.deps === "present" ? "was already installed" : "was installed"})`, `the railway tools for the agent inside: this server does not start there (${prepared.deps === "failed" ? "its dependency could not be installed" : "it failed to load"}); the agent inside will have no railway_* tools`),
    stage(prepared.registered === "claude", "registered with Claude Code in the sandbox (user scope) as railway-dev, with the sandbox as its home", prepared.registered === "no-claude" ? "not registered: no claude CLI in the sandbox" : "registering with Claude Code in the sandbox failed"),
    stage(prepared.note, `the hand-over note is at ${HANDOVER_PATH}; the agent inside is shown it by its first railway_status`, "the hand-over note could not be written"),
    describeHostRegistration(prepared, registered),
    prepared.repo ? "" : "  Note: this sandbox's workspace is not a git repository (it was brought up before the workspace path): the host's diff view will have nothing to show.",
    `The host's server is ${prepared.warm ? "already on this sandbox's disk: the open is a warm one (9 to 14 s measured)" : "not on this sandbox's disk yet: the first open downloads and starts it (43 s measured, 185 MB)"}. It is started by the host's own launcher when the environment is added; this tool does not start it.`,
    "What is left is in the host, by hand (T3 Code has no command to add an environment):",
    `  1. Once per Railway account: a public SSH key registered with it (the sandbox accepts only those).`,
    `  2. In T3 Code, add an SSH environment with exactly: host ${host}, port ${port}, user ${user}. If the dialog will not take a user name with colons, put this in ~/.ssh/config and add the alias "${alias}" instead:`,
    `       Host ${alias}`,
    `         HostName ${host}`,
    `         Port ${port}`,
    `         User ${user}`,
    `  3. Open the folder ${target.projectDir} there. The first time, sign the agent in where it runs (in the sandbox), as on any machine.`,
    "While this conversation's server runs, it is the client attached to the sandbox: tool calls the agent inside makes about forks, other sandboxes, or shipping are answered here. With no client attached those calls say so; the agent's own files, builds and checks do not need one.",
    "Not built: holding the door open after this conversation ends, the pairing link that would add the environment without the dialog, and removing a dead environment from the host's list.",
  ].filter(Boolean).join("\n");
}
