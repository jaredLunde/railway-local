// railway_open (docs/design/workspace.md 6.1; evidence: docs/design/t3-remote-spike.md): what the tool does itself
// to make a sandbox openable as a remote environment of the host, and the words for what is left to the person.
//
// Done here, in ONE exec in the sandbox, idempotently:
//   1. the lines a host's server started through a login shell needs, first in `/root/.profile` and in the file a login bash
//      reads instead when there is one: IS_SANDBOX=1, the browser-sandbox variable, the guard (the image's .profile is bash-only);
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

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { settleShellLine } from "../src/settle.ts";
import { lockWords } from "./workspace.ts";

const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

export const PROFILE_GUARD = '[ -n "${BASH_VERSION:-}" ] || return 0';
/**
 * What the host's server needs in its environment, which only a login shell can give it: T3's own launcher starts the
 * server on a remote through a login shell (`$SHELL -l -c …` or `sh -l`; read in T3 0.1.13's desktop bundle by door A)
 * and sets neither. IS_SANDBOX=1: as root, Claude Code refuses every full-access turn without it (door A's gate
 * `login`). T3CODE_SERVER_BROWSER_SANDBOX=0: the server's browser cannot start its own sandbox as root.
 */
export const PROFILE_EXPORTS = ["export IS_SANDBOX=1", "export T3CODE_SERVER_BROWSER_SANDBOX=0"];
const BLOCK_BEGIN = "# >>> rlocal: for a host's server started through a login shell (written by railway_open) >>>";
const BLOCK_END = "# <<< rlocal <<<";

/**
 * The lines railway_open keeps FIRST in the login files, as one marked block: the settle of a copy (the daemon
 * owner's own line, src/settle.ts `settleShellLine`: silent, status 0, one `cat` where there is nothing to settle), the
 * exports, and for `.profile` the guard (the image's .profile is bash-only, so a plain `sh -l` stops there, after the
 * exports). Pure.
 */
export function profileBlock(guard: boolean, settle = ""): string {
  return [BLOCK_BEGIN, ...(settle ? [settle] : []), ...PROFILE_EXPORTS, ...(guard ? [PROFILE_GUARD] : []), BLOCK_END].join("\n");
}

/**
 * Shell that puts the block first in `<home>/.profile` (read by `sh -l`, and by a login bash when it has no file of
 * its own), and in `<home>/.bash_profile` or `<home>/.bash_login` when one exists (a login bash reads the first of
 * those INSTEAD of .profile). Idempotent: an older block, or the lone guard line of an earlier version, is replaced.
 * Prints `__guard present|added|created|failed`, and `__bashfile <path>|none|failed`.
 */
export function profileScript(home = "/root", settle = ""): string {
  // awk: drop an existing block, and a guard line left first by an earlier version; keep everything else as it is.
  const strip = `awk -v b=${quote(BLOCK_BEGIN)} -v e=${quote(BLOCK_END)} -v g=${quote(PROFILE_GUARD)} '$0==b{skip=1;next} $0==e{skip=0;next} skip{next} !seen&&$0==g{seen=1;next} {seen=1;print}'`;
  const put = (file: string, block: string): string => `{ printf '%s\\n' ${quote(block)}; [ -f ${file} ] && ${strip} ${file}; true; } > ${file}.rlocal && if [ -f ${file} ] && cmp -s ${file}.rlocal ${file}; then rm -f ${file}.rlocal; R=present; elif [ -f ${file} ]; then cat ${file}.rlocal > ${file} && rm -f ${file}.rlocal && R=added || R=failed; else mv ${file}.rlocal ${file} && R=created || R=failed; fi`;
  return [
    `${put(`${home}/.profile`, profileBlock(true, settle))}; echo "__guard $R"`,
    `B=none; for F in ${home}/.bash_profile ${home}/.bash_login; do if [ -f "$F" ]; then B="$F"; break; fi; done`,
    `if [ "$B" = none ]; then echo "__bashfile none"; else ${put('"$B"', profileBlock(false, settle))}; [ "$R" = failed ] && echo "__bashfile failed" || echo "__bashfile $B"; fi`,
  ].join("\n");
}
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
  /** True when the sandbox is a fork: its disk is a copy of another sandbox's, the host's own state (~/.t3) included. */
  fork?: boolean;
  /** How this sandbox's disk came to be a copy, when it is one. `fork` above is the same as copy "fork". */
  copy?: "fork" | "template" | "resume";
}

/**
 * The hosts whose carried state the sandbox's daemon settles in a copy (its table: src/hosts.ts), and where each keeps
 * its state. railway_open removes nothing of a host's state and writes no mark of its own: the daemon is the one owner
 * of a copy's carried identity (decision copy-settle-2). This list is only for saying whose state was FOUND.
 */
export const SETTLED_HOSTS: Array<{ name: string; state: string; claimed: string }> = [{ name: "t3", state: "/root/.t3/userdata", claimed: "T3 0.1.x" }];

/** The MCP server's entry in the agent CLI's configuration inside the sandbox: this same server, at home there. */
export function insideServerConfig(target: OpenTarget, toolDir = TOOL_DIR): { command: string; args: string[]; env: Record<string, string> } {
  return {
    command: "node",
    args: ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", `${toolDir}/mcp/server.ts`],
    env: { RAILWAY_MCP_INSIDE: target.sandboxId, ...(target.name ? { RAILWAY_MCP_SANDBOX_NAME: target.name } : {}), RAILWAY_MCP_CWD: target.projectDir },
  };
}

/** The one script. Every step prints a line `__<step> <outcome>`; a step that fails says so and the rest still run. */
/** How long the started server may say nothing before the probe gives up, and the most one probe may take. */
export const PROBE_SILENCE_MS = 20_000;
export const PROBE_LIMIT_MS = 60_000;

/**
 * The probe: starts the server exactly as the agent CLI would (the registered command, arguments and variables), sends
 * `initialize` and `tools/list` over its stdin, and prints ONE line: `ok <ms> <n> tools`, or `fail <ms> <why>` with the
 * server's own error line. Bounded by silence (nothing on stdout or stderr for PROBE_SILENCE_MS) and by PROBE_LIMIT_MS.
 * A directory that exists proves nothing: a home was seen whose node_modules held 3,637 EMPTY files (a template saved
 * mid-install), and the server could not start in it. Plain JavaScript for `node -e`; no single quote in it.
 */
export function probeSource(config: { command: string; args: string[]; env: Record<string, string> }): string {
  return [
    `const { spawn } = require("child_process");`,
    `const began = Date.now();`,
    `const child = spawn(${JSON.stringify(config.command)}, ${JSON.stringify(config.args)}, { env: { ...process.env, ...${JSON.stringify(config.env)} }, stdio: ["pipe", "pipe", "pipe"] });`,
    `let out = "", err = "", done = false, seen = 0, timer;`,
    `const why = () => { const lines = err.split("\\n").map(line => line.trim()).filter(Boolean); return (lines.find(line => /Error|Cannot|ERR_/.test(line)) || lines[lines.length - 1] || "").slice(0, 240); };`,
    `const end = (ok, said) => { if (done) return; done = true; clearTimeout(timer); try { child.kill("SIGKILL"); } catch {} console.log((ok ? "ok " : "fail ") + (Date.now() - began) + " " + said); process.exit(0); };`,
    `const quiet = () => { clearTimeout(timer); timer = setTimeout(() => end(false, "no answer for ${PROBE_SILENCE_MS / 1000} s" + (why() ? ": " + why() : "")), ${PROBE_SILENCE_MS}); };`,
    `setTimeout(() => end(false, "not answered within ${PROBE_LIMIT_MS / 1000} s" + (why() ? ": " + why() : "")), ${PROBE_LIMIT_MS});`,
    `const send = message => child.stdin.write(JSON.stringify(message) + "\\n");`,
    `child.on("error", error => end(false, "could not be started: " + String(error && error.message).slice(0, 200)));`,
    `child.on("exit", code => end(false, "the server exited (" + code + ")" + (why() ? ": " + why() : "")));`,
    `child.stdin.on("error", () => {});`,
    `child.stderr.on("data", chunk => { err += chunk; quiet(); });`,
    `child.stdout.on("data", chunk => { out += chunk; quiet(); const lines = out.split("\\n"); for (; seen < lines.length - 1; seen += 1) { let message; try { message = JSON.parse(lines[seen]); } catch { continue; } if (message.id === 1) { if (!message.result) return end(false, "initialize was refused: " + JSON.stringify(message.error || message).slice(0, 200)); send({ jsonrpc: "2.0", method: "notifications/initialized" }); send({ jsonrpc: "2.0", id: 2, method: "tools/list" }); } if (message.id === 2) { const tools = message.result && message.result.tools; return Array.isArray(tools) && tools.length ? end(true, tools.length + " tools") : end(false, "tools/list answered with no tools: " + JSON.stringify(message.error || message).slice(0, 200)); } } });`,
    `send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "railway_open", version: "1" } } });`,
    `quiet();`,
  ].join("\n");
}

/**
 * Step 2 of the prepare, as shell: install the server's dependency when its directory is not there, START the server
 * and ask it (the probe); when it does not answer, remove node_modules, install once from clean, and ask again. Says
 * `__deps present|installed|reinstalled|failed`, then `__server answers <ms> <n> tools` or `__server fails <ms> <why>`
 * (and `__server first <ms> <why>` for a first failure a reinstall followed), and leaves SERVER_OK=1 or 0 for the
 * registration. `install` and `toolDir` are parameters so a test can run this against a scratch tree.
 */
export function serverStepScript(target: OpenTarget, options: { toolDir?: string; install?: string } = {}): string {
  const dir = options.toolDir ?? TOOL_DIR;
  const install = options.install ?? "npm install --omit=dev --no-audit --no-fund --silent";
  const config = insideServerConfig(target, dir);
  return [
    `PROBE() { node -e ${quote(probeSource(config))} 2>/dev/null || echo "fail 0 the probe itself could not run (no node?)"; }`,
    `if [ -d ${quote(dir)}/node_modules/@modelcontextprotocol/sdk ]; then DEPS=present; else (cd ${quote(dir)} && ${install}) >/dev/null 2>&1 && DEPS=installed || DEPS=failed; fi`,
    `P=$(PROBE); FIRST=""`,
    `case "$P" in ok*) ;; *) FIRST="$P"; rm -rf ${quote(dir)}/node_modules; (cd ${quote(dir)} && ${install}) >/dev/null 2>&1 && DEPS=reinstalled || DEPS=failed; P=$(PROBE);; esac`,
    `echo "__deps $DEPS"`,
    `[ -n "$FIRST" ] && echo "__server first \${FIRST#fail }"`,
    `case "$P" in ok*) SERVER_OK=1; echo "__server answers \${P#ok }";; *) SERVER_OK=0; echo "__server fails \${P#fail }";; esac`,
  ].join("\n");
}

/**
 * The registration with the agent CLI, made ONLY when the server answered (SERVER_OK=1, set by `serverStepScript`):
 * `__registered claude|failed|no-claude`. When it did not answer nothing is registered, and a registration found
 * there from before (a resume, a template) is said: `__registered not-started` or `__registered stale`. It is left
 * as it is: this tool does not remove what it cannot replace.
 */
export function registerStepScript(target: OpenTarget): string {
  const config = JSON.stringify(insideServerConfig(target));
  return `if ! command -v claude >/dev/null 2>&1; then echo "__registered no-claude"; elif [ "$SERVER_OK" = 1 ]; then claude mcp remove --scope user railway-dev >/dev/null 2>&1; claude mcp add-json --scope user railway-dev ${quote(config)} >/dev/null 2>&1 && echo "__registered claude" || echo "__registered failed"; elif claude mcp get railway-dev >/dev/null 2>&1; then echo "__registered stale"; else echo "__registered not-started"; fi`;
}

export function prepareScript(target: OpenTarget, note: string): string {
  return [
    // 1. The login files: the block (settle, exports, guard) first in /root/.profile, and in the file a login bash reads instead, if any.
    profileScript("/root", settleShellLine(target.projectDir)),
    // The check T3's own documentation gives: a login sh that finds the agent CLIs.
    `echo "__agents $(sh -lc 'for a in claude codex; do command -v $a >/dev/null 2>&1 && printf "%s " $a; done' 2>/dev/null)"`,
    `sh -lc true >/dev/null 2>&1 && echo "__login ok" || echo "__login failed"`,
    // 2. The railway tools for the agent inside: the server is STARTED once and must answer initialize and tools/list;
    //    only then is it registered with the agent CLI, for every project of this user.
    serverStepScript(target),
    registerStepScript(target),
    // 3. The hand-over note, outside the repository.
    `mkdir -p ${quote(HANDOVER_PATH.slice(0, HANDOVER_PATH.lastIndexOf("/")))} && printf '%s' ${quote(note)} > ${HANDOVER_PATH} && echo "__note written" || echo "__note failed"`,
    // 4. Is the host's server already on this disk?
    `if ls /root/.t3/runtime/versions/*/ >/dev/null 2>&1; then echo "__host warm"; else echo "__host cold"; fi`,
    // 5. Is the host's server running now? Its own runtime file names its pid; a pid that is not alive is not running.
    `SP=$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(${JSON.stringify(HOST_RUNTIME)},"utf8"));if(r.pid>0)console.log(r.pid)}catch{}' 2>/dev/null); if [ -n "$SP" ] && kill -0 "$SP" 2>/dev/null; then echo "__serving $SP"; else echo "__serving none"; fi`,
    // 6. Whose state is on this disk, of the hosts the daemon settles in a copy. Looked at only: nothing of a host's state is
    //    removed or marked here (the sandbox's daemon owns a copy's carried identity).
    `echo "__hoststate $(for h in ${SETTLED_HOSTS.map(host => `${host.name}:${host.state}`).join(" ")}; do [ -d "\${h#*:}" ] && printf '%s ' "\${h%%:*}"; done)"`,
    `[ -d ${quote(target.projectDir)}/.git ] && echo "__repo yes" || echo "__repo no"`,
    "echo __open_done",
  ].join("\n");
}

export interface Prepared {
  guard: string;
  /** The file a login bash reads instead of .profile, when there is one: the block was put there too. */
  bashFile?: string;
  agents: string[];
  login: boolean;
  deps: string;
  /** The server was started and answered initialize and tools/list. */
  serverLoads: boolean;
  /** What the probe said: how long it took, how many tools, or the server's own error; and a first failure that a reinstall from clean followed. */
  server?: { ms: number; tools?: number; error?: string; first?: string };
  registered: string;
  note: boolean;
  warm: boolean;
  repo: boolean;
  /** The pid of the host's server when it is running in the sandbox now. */
  serving?: number;
  /** Which hosts the daemon settles have state on this disk (looked at, never changed). */
  hostState?: string[];
}

/**
 * What is known today of a carried turn after a settle, and no more (decision copy-identity): the design claims it for
 * NO host until its proof legs pass. Seen once, from outside, for T3 0.1.x, with a stand-in doing the settle.
 */
const SETTLE_SEEN = "That is NOT proven yet, for any host: for T3 0.1.x it has been seen once, from outside, with a stand-in doing the settle (the carried turn showed as cancelled, with a 'Server restarted' notice). Do not rely on it. If a host's server was already running on the copy before the settle, nothing was settled.";

/** What railway_fork says when an agent INSIDE the base asked for the fork: the copy holds the asking turn, and what is and is not known of it when the fork is opened. */
export const FORK_CARRIES = `Each fork's disk is a copy of this sandbox's as it was at that moment, the host's own state included: its threads, this conversation among them, and THIS TURN, which the copy holds as in flight. A fork is NOT open in the host until it is opened (railway_open fork=<label>); opening it makes it an environment of its own. The fork's daemon settles what was carried before a host starts there, so that the turn it carried is cancelled and not carried on by itself. ${SETTLE_SEEN} What you do next happens here, not in the forks.`;

/**
 * For a sandbox whose disk is a COPY: what it carries of a host, who settles it, and what is not claimed. railway_open
 * itself removes nothing. EVERY copy gets a new host identity: a fork, a start from a template, and a resume of a
 * sandbox that no longer exists too (the host lists it as a new environment holding the carried threads; the old
 * entry stays dead). Empty for a sandbox that is not a copy. Pure.
 */
export function describeCopy(target: OpenTarget, prepared: Prepared, carried?: Carried): string {
  const kind = target.copy ?? (target.fork ? "fork" : undefined);
  // What the daemon itself says of this disk, as given: a host found running and left unsettled, a settle that failed, nothing claimed.
  const said = [
    ...(carried?.unsettled ?? []).map(each => `  NOT SETTLED  ${each.host}: ${each.why}.`),
    carried?.failed ? `  NOT SETTLED  ${carried.failed}.` : "",
    carried?.claimed === false && !carried.failed && !carried.unsettled?.length ? "  NOT CLAIMED  this sandbox's daemon claims nothing about what this disk carried." : "",
  ].filter(Boolean);
  if (!kind) return said.join("\n");
  return [describeCopyLine(target, prepared, kind), `  note  ${NEW_ENTRY}`, ...said].join("\n");
}

/** What the sandbox's daemon reports of what its disk carried (`/state` `carried`): printed as given. */
export interface Carried {
  unsettled?: Array<{ host: string; base?: string; why: string }>;
  failed?: string;
  claimed?: false;
}

/** What the sandbox's daemon says of the sandbox as an agent's home (`/state`): each printed as given. */
export interface HomeState {
  /** A host's turn is in flight in its own state and its server is not running there: one sentence each. */
  orphanedTurns?: string[];
  /** Present only while a host is registered and the machine reports under 3,000 MB (a small sandbox; a medium reports 4,051 MB and is fine); the sentence names the size from the sandbox's own record when it has one. */
  homeFit?: string;
  /** The daemon's lock when it is not open, in the client's form: it answers and does not serve. */
  lock?: string;
  /** Synchronous calls that held the daemon's loop in the last five minutes (`loop.blocks`), the longest first. */
  blocks?: Array<{ ms: number; what: string; where?: string }>;
  /** What the ready procedure took this copy's data to be, when the daemon says (decision ready-data-unknown): the same, a copy, fresh, or unknown. */
  data?: { is: string; why?: string };
}

/**
 * What the ready procedure took a copy's data to be, out of a `/state` or `/ready` reply: the daemon's own field when
 * it gives one (`data: { is, why }`, or the bare word), else its step's sentence ("…; the data is unknown: …"). Pure.
 */
export function dataOf(state: unknown): { is: string; why?: string } | undefined {
  const read = (state ?? {}) as { data?: unknown; step?: { what?: unknown } };
  const known = (word: unknown): word is string => typeof word === "string" && ["same", "copy", "fresh", "unknown"].includes(word);
  if (known(read.data)) return { is: read.data };
  const field = read.data as { is?: unknown; why?: unknown } | undefined;
  if (field && known(field.is)) return { is: field.is, ...(typeof field.why === "string" && field.why.trim() ? { why: field.why.trim() } : {}) };
  const said = typeof read.step?.what === "string" ? /the data is (unknown|fresh|a copy|the same)\b(?:[^(]*\((?:read from the disk: )?([^)]*)\))?/.exec(read.step.what) : null;
  if (!said) return undefined;
  const is = said[1] === "a copy" ? "copy" : said[1] === "the same" ? "same" : said[1]!;
  return { is, ...(said[2] && said[2] !== "said by the caller" ? { why: said[2] } : {}) };
}

/**
 * The third value in words (decision ready-data-unknown): the disk could not tell whether this copy's data is the
 * source's, so it is NOT taken to be fresh, and a command that ran once keeps its claim. "" for the other three, which
 * need no warning (same and copy: claims stand, rightly; fresh: claims were cleared). Pure.
 */
export function describeData(data: HomeState["data"]): string {
  if (data?.is !== "unknown") return "";
  return `THIS COPY'S DATA IS UNKNOWN: the sandbox could not tell whether its data is the same data its source had or new data${data.why ? ` (${data.why})` : ""}. It is not treated as fresh: a command that ran once on the source (railway_run once="<name>") keeps its claim and will NOT run again here. If the data is in fact new, such a command (a migration, a seed) has not run on it: look at the data with railway_run before relying on it, and run one again only with rerun="<name>" and only when the person says so.`;
}

/** A held loop is said from this long: shorter ones are in /state for whoever measures, and are not news to an agent. */
export const BLOCK_SAID_MS = 1000;

/** Those two fields out of a `/state` reply, whatever else it holds. Pure. */
export function homeStateOf(state: unknown): HomeState {
  const read = (state ?? {}) as { orphanedTurns?: unknown; homeFit?: unknown };
  const turns = Array.isArray(read.orphanedTurns) ? read.orphanedTurns.filter((each): each is string => typeof each === "string" && each.trim() !== "") : [];
  const lock = lockWords(state);
  const rows = (state as { loop?: { blocks?: unknown } } | null | undefined)?.loop?.blocks;
  const blocks = (Array.isArray(rows) ? rows : []).filter((row): row is { ms: number; what: string; where?: string } => Boolean(row) && typeof (row as { ms?: unknown }).ms === "number" && typeof (row as { what?: unknown }).what === "string").map(row => ({ ms: row.ms, what: row.what, ...(typeof row.where === "string" ? { where: row.where } : {}) }));
  const data = dataOf(state);
  return { ...(turns.length ? { orphanedTurns: turns } : {}), ...(typeof read.homeFit === "string" && read.homeFit.trim() ? { homeFit: read.homeFit } : {}), ...(lock ? { lock } : {}), ...(blocks.length ? { blocks } : {}), ...(data ? { data } : {}) };
}

/**
 * The daemon's own account of what held its loop: said when a call held it for a second or more in the last five
 * minutes, because every tool call (an edit included) waits behind such a call. The longest three, as the daemon
 * names them (the program and its first plain words, and the line of rlocal that called it). "" otherwise. Pure.
 */
export function describeBlocks(blocks: HomeState["blocks"]): string {
  const slow = (blocks ?? []).filter(row => row.ms >= BLOCK_SAID_MS).sort((a, b) => b.ms - a.ms);
  if (!slow.length) return "";
  return `The sandbox's daemon was held by ${slow.length} slow call${slow.length === 1 ? "" : "s"} of its own in the last five minutes, and answers nothing while one runs (a tool call, an edit included, waits behind it): ${slow.slice(0, 3).map(row => `${row.what} ${(row.ms / 1000).toFixed(1)} s${row.where ? ` (${row.where})` : ""}`).join("; ")}. That is the daemon's own account; if calls to this sandbox were slow, this is one reason, and it is rlocal's, not your code's.`;
}

/**
 * What leads railway_open's result and a railway_status of that sandbox when its daemon says a turn has nobody
 * carrying it out, or that the machine is too small to be an agent's home: the daemon's sentences as given, then what
 * the person can do. Seen live (door A): a small home ran out of memory, the platform restarted everything in it, the
 * host's server did not come back, and the thread read "running" for ever. "" when the daemon says neither. Pure.
 */
export function describeHome(home: HomeState | undefined, tool: "open" | "status", other?: string): string {
  const turns = home?.orphanedTurns ?? [];
  // A sandbox this checkout did not make: its home state is that sandbox's, said as that, and nothing in it is an instruction to this agent.
  if (other) {
    return [
      ...turns.map(sentence => `In ${other} (not this checkout's sandbox), its own daemon reports of a thread that is not yours: ${sentence}`),
      turns.length ? `That is for whoever works in ${other}: do not open it, wake it or act on it unless the person asks you to.` : "",
      home?.lock ? `${other}'s workspace daemon answers, but ${home.lock}: it serves no read, edit or run until that is lifted.` : "",
      home?.homeFit ? `${other} is small for an agent's home (${home.homeFit}): a fact about that sandbox, not about yours.` : "",
      home?.data?.is === "unknown" ? `${other}'s data is unknown to its own daemon (whether it is its source's data or new): commands that ran once there keep their claims.` : "",
    ].filter(Boolean).join("\n");
  }
  return [
    ...turns.map(sentence => `NOTHING IS CARRYING OUT A TURN: ${sentence}`),
    turns.length
      ? `What to do: ${tool === "open" ? "open the sandbox in the host application now (the steps below)" : "open the sandbox in the host application again (railway_open says how)"}, so that the host's server starts there. Until then the thread's turn will go on reading as running in the host application, and nothing is working on it; tell the person that.`
      : "",
    home?.lock ? `The sandbox's workspace daemon answers, but ${home.lock}: it serves no read, edit or run until that is lifted${/^its lock is failed/.test(home.lock) ? " (a sandbox that failed to become ready can only be destroyed)" : /^its lock is closing/.test(home.lock) ? " (it is being destroyed)" : ""}.` : "",
    describeBlocks(home?.blocks),
    describeData(home?.data),
    home?.homeFit ? `TOO SMALL TO BE AN AGENT'S HOME: ${home.homeFit}. A sandbox's size cannot be changed: a larger one is a new sandbox (railway_up target="sandbox" size="medium" or larger, which is the default). Tell the person before more work is started in this one.` : "",
  ].filter(Boolean).join("\n");
}

/**
 * What the person sees in the host application for ANY copy (a fork, a start from a template, a resume): said in the
 * copy words of every open. Seen live once (T3 0.1.13, after a resume): the old entry never connects again, and by
 * hand it is More actions, Remove from this device…, Confirm.
 */
export const NEW_ENTRY = "The host application will list this as a NEW environment; the entry of the sandbox it continues stays dead: remove it there (More actions, Remove from this device…).";

// ---- the local port a sandbox is opened on, and which host identity it was opened for ------------------------------
//
// A copy has a new host identity. Opened on a local port an EARLIER identity was opened on from this machine, the
// host application refuses it without a word ("This address now runs a different T3 Code install", and the new link
// adds nothing). So a port belongs to the one identity it was first opened for, for good: the same identity reopened
// keeps its port (the application reconnects by itself), and any other identity gets a port no identity has had.
// Nothing here holds a forward: whatever does (today test/door-a/door.ts) asks this for its port and records it.

/** Local port -> the identity it was opened for (a sandbox's id: every copy is a new sandbox, with a new host identity). */
export type DoorRecord = Record<string, { identity: string; name?: string; at: string }>;

/** Where this machine keeps that record: one file for the machine, since a port is the machine's. */
export const doorRecordPath = (): string => process.env.RLOCAL_DOORS_FILE?.trim() || join(homedir(), ".cache", "railway-local", "doors.json");

export function readDoorRecord(path = doorRecordPath()): DoorRecord {
  try {
    const read = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return read && typeof read === "object" && !Array.isArray(read) ? (read as DoorRecord) : {};
  } catch {
    return {};
  }
}

export function writeDoorRecord(record: DoorRecord, path = doorRecordPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

/** The port this identity was opened on before, if any. Pure. */
export const doorPortOf = (record: DoorRecord, identity: string): number | undefined => {
  const found = Object.entries(record).filter(([, entry]) => entry?.identity === identity).sort((a, b) => String(b[1].at).localeCompare(String(a[1].at)))[0];
  return found ? Number(found[0]) : undefined;
};

/** May `identity` be opened on `port`? Only when no OTHER identity was ever opened on it from this machine. Pure. */
export const doorPortAllowed = (record: DoorRecord, port: number, identity: string): boolean => !record[String(port)] || record[String(port)]!.identity === identity;

/** The record with `identity` opened on `port`. Refuses, by throwing, a port another identity has had: it is never overwritten. Pure. */
export function noteDoor(record: DoorRecord, port: number, identity: string, at: string, name?: string): DoorRecord {
  if (!doorPortAllowed(record, port, identity)) throw new Error(`Local port ${port} was opened for another sandbox (${record[String(port)]!.name ?? record[String(port)]!.identity}) from this machine: a sandbox with a different host identity is never opened on it. Choose another port.`);
  return { ...record, [String(port)]: { identity, ...(name ? { name } : {}), at } };
}

/**
 * The local port to open `identity` on: its own earlier port when it has one and that port is free now (the host
 * application reconnects to it by itself); otherwise a free port that NO identity was opened on before. `asked` (a
 * port the caller was told to use) is taken only if it is allowed; if not, it is refused in words, never used.
 */
export async function chooseDoorPort(given: { record: DoorRecord; identity: string; isFree: (port: number) => Promise<boolean>; freePort: () => Promise<number>; asked?: number }): Promise<{ port: number; kept: boolean }> {
  const { record, identity } = given;
  if (given.asked) {
    if (!doorPortAllowed(record, given.asked, identity)) throw new Error(`Local port ${given.asked} was opened for another sandbox (${record[String(given.asked)]!.name ?? record[String(given.asked)]!.identity}) from this machine: a sandbox with a different host identity is never opened on it, because the host application would refuse it without saying why. Leave the port out and one is chosen.`);
    return { port: given.asked, kept: doorPortOf(record, identity) === given.asked };
  }
  const before = doorPortOf(record, identity);
  if (before !== undefined && (await given.isFree(before))) return { port: before, kept: true };
  for (let tries = 0; tries < 50; tries += 1) {
    const port = await given.freePort();
    if (doorPortAllowed(record, port, identity) && port !== before) return { port, kept: false };
  }
  throw new Error("No free local port was found that no other sandbox was opened on from this machine (50 tried).");
}

/** What the opener says of the port it chose. Pure. */
export function describeDoorPort(chosen: { port: number; kept: boolean }, copy: boolean): string {
  if (chosen.kept) return `Opened on local port ${chosen.port}, the port this same sandbox was opened on before: the host application reconnects to its existing entry by itself.`;
  return `Opened on local port ${chosen.port}, a port no sandbox was opened on from this machine before.${copy ? ` ${NEW_ENTRY}` : ""}`;
}

function describeCopyLine(target: OpenTarget, prepared: Prepared, kind: NonNullable<OpenTarget["copy"]>): string {
  const found = SETTLED_HOSTS.filter(host => prepared.hostState?.includes(host.name));
  const it = kind === "fork" ? "this fork" : "this sandbox";
  const from = kind === "fork" ? "the base" : kind === "template" ? "the saved sandbox" : "the sandbox it continues";
  const what =
    kind === "fork"
      ? "This is a fork: its disk is a copy of the base's, a host's own state included (its threads, the base's identity, and any turn that was in flight in the base when the fork was made, the asking turn among them when an agent inside asked for the fork)."
      : kind === "template"
        ? "This sandbox was started from a template: its disk is a copy of the saved sandbox's, a host's own state included (its threads, the saved sandbox's identity, and any turn that was in flight when it was saved)."
        : "This sandbox was RESUMED from the disk the platform held of one that no longer exists: a host's own state is on it (its threads, the old sandbox's identity, and any turn that was in flight when the disk was taken).";
  const identity = kind === "resume" ? `the host takes ${it} for a NEW environment, as with every copy: the host application lists it as a new environment that holds the carried threads, and the entry of the sandbox it continues stays dead` : `the host takes ${it} for a NEW environment of its own`;
  const owner = `This tool removed nothing of it: the sandbox's daemon is the one that settles what a copy carried, before a host starts there (at its own start and when the copy is made ready), so that ${identity}, and a carried turn is cancelled and not carried on by itself.`;
  const running = prepared.serving !== undefined ? ` A host's server is ALREADY RUNNING here (pid ${prepared.serving}): if it started before the daemon's settle, it started on the carried state and nothing was settled; this tool cannot tell which.` : "";
  if (found.length) return `  note  ${what} ${owner} ${SETTLE_SEEN} The daemon has an entry for ${found.map(host => host.name).join(", ")}, whose state is on this disk; a host it has no entry for is not settled at all.${running}`;
  return `  note  ${what} ${owner} ${SETTLE_SEEN} NO state of a host the daemon knows (${SETTLED_HOSTS.map(host => host.name).join(", ")}) is on this disk: if you open ${it} in any other host, nothing settles what that host carried, and that no turn carried from ${from} runs here unasked is NOT claimed.${running}`;
}

/**
 * The sandbox's COUNTED SESSION (decision long-think): the platform's reaper is held off only by a durable session whose
 * process runs (`rlocal up --serve --durable`, started from OUTSIDE by the client's `startSession`). An agent inside,
 * a hold, a registered host: none of them holds anything where no such session runs, and nothing inside can start one.
 * A fork's session ends by its linger when nobody uses it, so a fork opened later may have none.
 */
export type Session = { how: "running" } | { how: "started"; ms: number } | { failed: string };

/**
 * Makes sure the counted session runs in the sandbox being opened: asks its daemon (`/state`: `alive.session.running`),
 * and when it is not running, or no daemon answers, starts it through the client and waits until the daemon says it runs.
 * `state` resolves with the daemon's reply or throws when no daemon answers; `start` is the client's `startSession`.
 */
export async function ensureSession(deps: { state: () => Promise<unknown>; start: () => Promise<unknown>; waitMs?: number; pauseMs?: number }): Promise<Session> {
  const running = async (): Promise<boolean | undefined | "unanswered"> => {
    try {
      const reply = (await deps.state()) as { alive?: { session?: { running?: unknown } } } | null;
      return reply?.alive?.session ? reply.alive.session.running === true : undefined;
    } catch {
      return "unanswered";
    }
  };
  const first = await running();
  if (first === true) return { how: "running" };
  // A daemon that answers and says nothing of a session is not one that runs as a sandbox's session: starting one beside it could displace it.
  if (first === undefined) return { failed: "this sandbox's daemon answered but did not say whether its counted session runs, so none was started" };
  const began = Date.now();
  try {
    await deps.start();
  } catch (error) {
    return { failed: `the counted session could not be started (${(error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200)})` };
  }
  const until = Date.now() + (deps.waitMs ?? 30_000);
  for (;;) {
    if ((await running()) === true) return { how: "started", ms: Date.now() - began };
    if (Date.now() >= until) return { failed: `the counted session was started, but after ${Math.round((deps.waitMs ?? 30_000) / 1000)} s the sandbox's daemon does not say it is running` };
    await new Promise(resolve => setTimeout(resolve, deps.pauseMs ?? 1000));
  }
}

/** The result line for the counted session. Pure. */
export function describeSession(session: Session | undefined): string {
  if (!session) return "";
  if ("failed" in session) return `  NOT DONE  counted session: ${session.failed}. Without it nothing holds this sandbox: it is reaped at its idle timeout even with an agent mid-turn inside. Call railway_open again.`;
  return `  done  counted session: ${session.how === "running" ? "running" : `started now (${(session.ms / 1000).toFixed(1)} s; it was not running)`}. It is what keeps the platform from reaping this sandbox while there is work in hand inside (a turn in flight, a held door); it ends by itself when there has been none for a while.`;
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
/** The probe's lines out of the prepare's output. Pure. */
function serverSaid(output: string): { server?: NonNullable<Prepared["server"]> } {
  const ok = /^__server answers (\d+) (\d+) tools$/m.exec(output);
  const bad = /^__server fails (\d+) (.*)$/m.exec(output);
  const first = /^__server first (\d+) (.*)$/m.exec(output);
  if (!ok && !bad) return {};
  const firstMs = first ? Number(first[1]) : 0;
  return { server: { ms: Number((ok ?? bad)![1]) + firstMs, ...(ok ? { tools: Number(ok[2]) } : { error: bad![2]!.trim() }), ...(first ? { first: first[2]!.trim() } : {}) } };
}

export function parsePrepared(output: string): Prepared | undefined {
  if (!output.includes("__open_done")) return undefined;
  const said = (step: string): string => new RegExp(`^__${step} ?(.*)$`, "m").exec(output)?.[1]?.trim() ?? "";
  return { guard: said("guard"), agents: said("agents").split(/\s+/).filter(Boolean), login: said("login") === "ok", deps: said("deps"), serverLoads: /^__server (loads$|answers )/m.test(output), ...serverSaid(output), registered: said("registered"), note: said("note") === "written", warm: said("host") === "warm", repo: said("repo") === "yes", ...(/^\d+$/.test(said("serving")) ? { serving: Number(said("serving")) } : {}), ...(said("bashfile") && said("bashfile") !== "none" ? { bashFile: said("bashfile") } : {}), ...(/^__hoststate/m.test(output) ? { hostState: said("hoststate").split(/\s+/).filter(Boolean) } : {}) };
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
    input.check?.trim() ? `${input.check.trim()}\n(A copy of the last verified record as it was read at ${input.at}, when this note was written: the note is not updated afterwards. railway_status and railway_check say what holds now.)` : `No passing railway_check is on record. (As read at ${input.at}, when this note was written.)`,
    "",
    "You are in the sandbox: edit the code here with your own file tools and shell. Reach any fork or other sandbox through the railway_* workspace tools, naming it. To ship, call railway_ship: this repository has no remote of its own.",
    "",
  ].join("\n");
}

/** Where a sandbox answers SSH. Only raildev's endpoint has been measured (the spike); nothing is claimed for another. */
export const SSH_ENDPOINT = { raildev: { host: "ssh.railway-develop.com", port: 2222 } } as const;

/** The result of railway_open: each stage as it came out, the exact target, and the steps that are the person's. Pure. */
export function describeOpen(target: OpenTarget, prepared: Prepared, took: { ms: number }, registered?: HostRegistered, session?: Session, carried?: Carried, home?: HomeState): string {
  const user = `sbx:${target.environmentId}:${target.sandboxId}`;
  const { host, port } = SSH_ENDPOINT.raildev;
  const alias = `sandbox-${target.name ?? target.sandboxId.slice(0, 8)}`;
  const who = target.name ? `${target.name} (${target.sandboxId.slice(0, 8)})` : target.sandboxId.slice(0, 8);
  const stage = (ok: boolean, good: string, bad: string): string => (ok ? `  done  ${good}` : `  NOT DONE  ${bad}`);
  const ready = prepared.guard !== "failed" && prepared.bashFile !== "failed" && prepared.login && !(session && "failed" in session);
  const lines = `the settle of a copy (it does nothing where the disk is this sandbox's own), IS_SANDBOX=1 and T3CODE_SERVER_BROWSER_SANDBOX=0 (a turn as root is refused without the first), then the guard line`;
  const also = prepared.bashFile && prepared.bashFile !== "failed" ? `, and in ${prepared.bashFile}, which a login bash reads INSTEAD of .profile` : "";
  return [
    describeHome(home, "open"),
    `Sandbox ${who} is ${ready ? "prepared to be opened" : "NOT ready to be opened"} as a remote environment (${(took.ms / 1000).toFixed(1)} s). Nothing was copied or converted: it is the same sandbox, code and data this thread works in, and this thread keeps working.`,
    "Prepared in the sandbox:",
    stage(
      ["present", "added", "created"].includes(prepared.guard) && prepared.bashFile !== "failed",
      `login shell: the lines the host's launcher needs (${lines}) are ${prepared.guard === "present" ? "already" : "now"} first in /root/.profile${prepared.guard === "created" ? " (there was none: it was made)" : ""}${also}; \`sh -l\` runs${prepared.agents.length ? `; it finds ${prepared.agents.join(" and ")}` : "; it finds NO agent CLI (claude, codex)"}`,
      `login shell: the lines the host's launcher needs could not be written to ${prepared.guard === "failed" ? "/root/.profile" : "the file a login bash reads (/root/.bash_profile or /root/.bash_login)"}: a host's server started through it lacks IS_SANDBOX=1, and a turn as root is refused${prepared.login ? "" : "; `sh -l` fails, so the host's launcher will too"}`,
    ),
    stage(
      prepared.serverLoads,
      `the railway tools for the agent inside: this server starts there${prepared.server?.tools ? ` and answered initialize and tools/list (${prepared.server.tools} tools, ${(prepared.server.ms / 1000).toFixed(1)} s for the asking)` : ""} (its dependency ${prepared.deps === "present" ? "was already installed" : prepared.deps === "reinstalled" ? `was REINSTALLED from clean: what was there did not start (${prepared.server?.first ?? "no reason given"})` : "was installed"})`,
      `the railway tools for the agent inside: this server does NOT start there${prepared.deps === "reinstalled" ? ", also after its dependency was removed and installed again from clean" : prepared.deps === "failed" ? " and its dependency could not be installed" : ""}: ${prepared.server?.error ?? "it failed to load"}. The agent inside will have no railway_* tools`,
    ),
    stage(
      prepared.registered === "claude",
      "registered with Claude Code in the sandbox (user scope) as railway-dev, with the sandbox as its home",
      prepared.registered === "no-claude"
        ? "not registered: no claude CLI in the sandbox"
        : prepared.registered === "stale"
          ? "NOT registered now: the server does not start there. A registration named railway-dev from before is still in the sandbox and was left as it is: it points at this same server and will fail the same way"
          : prepared.registered === "not-started"
            ? "not registered: the server does not start there, and a registration to it would only give the agent a tool server that fails"
            : "registering with Claude Code in the sandbox failed",
    ),
    stage(prepared.note, `the hand-over note is at ${HANDOVER_PATH}; the agent inside is shown it by its first railway_status`, "the hand-over note could not be written"),
    describeCopy(target, prepared, carried),
    describeSession(session),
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
