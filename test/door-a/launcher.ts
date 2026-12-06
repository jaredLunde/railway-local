// T3's own launcher's command line, run through this harness's ssh (not the app): does a server it would start get
// what the login profile gives? Read in T3 Code 0.1.13's desktop bundle (apps/desktop/dist-electron/main.cjs,
// baseSshArgs and remoteLoginShellArgs): the app runs the system ssh with
//   -o BatchMode=yes -o ConnectTimeout=10 -o RemoteCommand=none -o RequestTTY=no [-p port] user@host <remote command>
// and the remote command is the `sh -c 'case "${SHELL##*/}" in …'` below, with its launcher script on standard input.
// Here the script on standard input is a probe instead of T3's launcher; everything before it is T3's, verbatim.
// What this does NOT show: that the app's "Add environment" form accepts this sandbox's SSH user, or the person's key.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/door-a/launcher.ts --label s1
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SSH_HOST, aimAtRaildev, ensureSshKey, evidenceDir, loadState, option, redact, sshArgs } from "./lib.ts";

const state = loadState(option("--label", "s1"));
const sandboxId = option("--sandbox", state.sandbox!.id);
await aimAtRaildev();
await ensureSshKey(state);
/** T3's remoteLoginShellArgs(), with no arguments: verbatim. */
const REMOTE = ["sh", "-c", `'case "\${SHELL##*/}" in bash|zsh|ksh|fish|nu) exec "$SHELL" -l -c "exec sh -s" ;; *) exec sh -l -s ;; esac'`];
const probe = [
  `echo "__shell SHELL=$SHELL; this script runs in: $(readlink /proc/$$/exe); parent: $(tr '\\0' ' ' < /proc/$PPID/cmdline 2>/dev/null)"`,
  `echo "__env IS_SANDBOX=\${IS_SANDBOX-unset} T3CODE_SERVER_BROWSER_SANDBOX=\${T3CODE_SERVER_BROWSER_SANDBOX-unset}"`,
  `echo "__sandbox RAILWAY_SANDBOX_ID=\${RAILWAY_SANDBOX_ID-unset}; /etc/environment has it: $(grep -c '^RAILWAY_SANDBOX_ID=' /etc/environment 2>/dev/null); the disk's record (/work/.rlocal/seed.json): $(node -e 'try{console.log(JSON.parse(require("fs").readFileSync("/work/.rlocal/seed.json","utf8")).sandbox)}catch{console.log("unreadable")}' 2>&1)"`,
  `echo "__mark $(cat /work/*/.railway/local/workspace/settled-for 2>/dev/null)"`,
  `for F in /root/.bash_profile /root/.bash_login /root/.profile /etc/profile; do [ -f "$F" ] && echo "__file $F exists ($(wc -l < "$F") lines)" || echo "__file $F absent"; done`,
  `echo "__profile_head"; head -n 14 /root/.profile 2>&1 | cut -c1-200; echo "__profile_head_end"`,
  `echo "__path node=$(command -v node || echo none) claude=$(command -v claude || echo none)"`,
  `echo "__versions $(ls /root/.t3/runtime/versions 2>/dev/null | tr '\\n' ' '); install-complete: $(cat /root/.t3/runtime/versions/*/.install-complete 2>/dev/null | tr '\\n' ' ')"`,
  "echo __probe_done",
].join("\n");
const t3Args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "RemoteCommand=none", "-o", "RequestTTY=no"];
let ran = { status: 1 as number | null, stdout: "", stderr: "" };
for (let attempt = 0; attempt < 4; attempt += 1) {
  ran = spawnSync("ssh", [...sshArgs(state, sandboxId), ...t3Args, SSH_HOST, ...REMOTE], { input: `${probe}\n`, encoding: "utf8", timeout: 60_000 });
  if (/__probe_done/.test(ran.stdout) || !/verify your SSH key/.test(ran.stderr)) break;
}
// The same probe through a shell that is NOT a login shell: what the profile adds is the difference.
const plain = spawnSync("ssh", [...sshArgs(state, sandboxId), ...t3Args, SSH_HOST, "sh", "-s"], { input: `echo "__env IS_SANDBOX=\${IS_SANDBOX-unset} T3CODE_SERVER_BROWSER_SANDBOX=\${T3CODE_SERVER_BROWSER_SANDBOX-unset}"\n`, encoding: "utf8", timeout: 60_000 });
const text = redact([
  `# at ${new Date().toISOString()}, sandbox ${sandboxId}; ssh options after this harness's own key options: ${t3Args.join(" ")}`,
  `# remote command (T3's, verbatim): ${REMOTE.join(" ")}`,
  `# exit ${ran.status}`,
  ran.stdout.trim(),
  ran.stderr.trim() ? `# stderr: ${ran.stderr.trim().slice(0, 400)}` : "# stderr: (none)",
  `# the same variables through a plain \`sh -s\` (no login shell): ${plain.stdout.trim() || plain.stderr.trim().slice(0, 200)}`,
].join("\n"));
writeFileSync(join(evidenceDir(state), "t3-launcher-line.txt"), `${text}\n`);
console.log(text);
process.exit(0);
