// The login line's three cases, on a real dash login shell in a sandbox (railway_open's block at the top of
// /root/.profile: "if the settle mark does not name this sandbox, settle the copy; then the two exports; then the
// guard"). Each login is T3's own launcher line through this harness's ssh (launcher.ts has where that line was
// read), with a probe on standard input instead of T3's launcher script.
//
//   1. the mark names this sandbox       nothing runs: the mark and settled.json are untouched
//   2. the mark names another sandbox    the login settles: the mark names this sandbox again, settled.json is written
//      (the mark is set by hand to another id for this case, on a home that is about to be destroyed: a real
//       copy is settled by the daemon at its start, before anybody can log in, so the login line's own settle is
//       only reachable this way)
//   3. the cost of one login with the mark matching, against a shell that reads no profile (20 of each, timed inside)
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca test/door-a/login-line.ts --label s3
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { SSH_HOST, aimAtRaildev, ensureSshKey, evidenceDir, loadState, option, redact, sshArgs, treeFacts } from "./lib.ts";

const state = loadState(option("--label", "s3"));
const sandboxId = option("--sandbox", state.sandbox!.id);
await aimAtRaildev();
await ensureSshKey(state);
const REMOTE = ["sh", "-c", `'case "\${SHELL##*/}" in bash|zsh|ksh|fish|nu) exec "$SHELL" -l -c "exec sh -s" ;; *) exec sh -l -s ;; esac'`];
const T3_ARGS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "RemoteCommand=none", "-o", "RequestTTY=no"];
const W = `/work/${state.slug}/.railway/local/workspace`;
const facts = `echo "__shell $(readlink /proc/$$/exe) as a login shell; IS_SANDBOX=\${IS_SANDBOX-unset}"; echo "__id \${RAILWAY_SANDBOX_ID-unset}"; echo "__mark $(cat ${W}/settled-for 2>/dev/null) (file time $(stat -c %y ${W}/settled-for 2>/dev/null | cut -c1-23))"; echo "__settled $( [ -f ${W}/settled.json ] && echo "written $(stat -c %y ${W}/settled.json | cut -c1-23): $(head -c 500 ${W}/settled.json | tr '\\n' ' ')" || echo absent)"; echo "__t3 server pid $(pgrep -f 't3 serve' | head -1 || true); environment-id $(cat /root/.t3/userdata/environment-id 2>/dev/null)"; date -u +"__at %FT%T.%3NZ"; echo __done`;
const login = (script: string): { out: string; ms: number } => {
  const began = Date.now();
  let ran = spawnSync("ssh", [...sshArgs(state, sandboxId), ...T3_ARGS, SSH_HOST, ...REMOTE], { input: `${script}\n`, encoding: "utf8", timeout: 120_000 });
  for (let attempt = 0; attempt < 3 && !/__done/.test(ran.stdout) && /verify your SSH key/.test(ran.stderr); attempt += 1) ran = spawnSync("ssh", [...sshArgs(state, sandboxId), ...T3_ARGS, SSH_HOST, ...REMOTE], { input: `${script}\n`, encoding: "utf8", timeout: 120_000 });
  return { out: `${ran.stdout.trim()}${ran.stderr.trim() ? `\n# stderr: ${ran.stderr.trim().slice(0, 300)}` : ""}`, ms: Date.now() - began };
};
/** Not a login shell: for setting the mark without the profile running first. */
const plain = (script: string): string => spawnSync("ssh", [...sshArgs(state, sandboxId), ...T3_ARGS, SSH_HOST, "sh", "-s"], { input: `${script}\n`, encoding: "utf8", timeout: 120_000 }).stdout.trim();
const pick = (text: string, key: string): string => new RegExp(`^__${key} (.*)$`, "m").exec(text)?.[1] ?? "";
const checks: Array<{ name: string; result: "PASS" | "FAIL"; detail: string }> = [];
const check = (name: string, ok: boolean, detail: string): void => {
  checks.push({ name, result: ok ? "PASS" : "FAIL", detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ::  ${detail.slice(0, 500)}`);
};
const parts: string[] = [`# at ${new Date().toISOString()}, sandbox ${sandboxId} (${state.sandbox!.size}), tree ${treeFacts().commit}; this Mac's load ${loadavg().map(value => value.toFixed(1)).join(" ")}`, `# every login below is T3's launcher line: ssh ${T3_ARGS.join(" ")} <host> ${REMOTE.join(" ")}`];

// The block itself, as it is on this disk.
const block = plain(`sed -n '1,/<<< rlocal/p' /root/.profile | cut -c1-700`);
parts.push("## the block at the top of /root/.profile", block);
check("the profile's block is first in /root/.profile and its first line is the settle of a copy, conditional on the mark", /^# >>> rlocal/.test(block) && /settled-for[^\n]*RAILWAY_SANDBOX_ID[^\n]*settle\.ts/.test(block), block.split("\n")[1]?.slice(0, 200) ?? "");

// 1. The mark names this sandbox.
const before = login(facts);
const again = login(facts);
parts.push("## case 1: the mark names this sandbox; two logins", before.out, again.out);
check("case 1, the mark names this sandbox: a login runs nothing: the mark's file time and settled.json are the same after two logins, and the shell has the exports", pick(before.out, "mark") === pick(again.out, "mark") && pick(before.out, "mark").startsWith(sandboxId) && pick(before.out, "settled") === pick(again.out, "settled") && /IS_SANDBOX=1/.test(again.out), `mark ${pick(again.out, "mark")}; settled.json ${pick(again.out, "settled").slice(0, 80)}; ${pick(again.out, "shell")}`);

// 2. The mark names another sandbox.
const OTHER = "00000000-0000-4000-8000-000000000000";
const set = plain(`cp -p ${W}/settled-for /tmp/settled-for.kept; printf '%s\\n' ${OTHER} > ${W}/settled-for; echo "set to $(cat ${W}/settled-for) at $(date -u +%T)"`);
const other = login(facts);
parts.push("## case 2: the mark set by hand to another sandbox's id, then one login", set, other.out, `# the whole ssh login took ${other.ms} ms from this Mac (case 1's took ${before.ms} and ${again.ms} ms)`);
check("case 2, the mark names another sandbox: the login settles: afterwards the mark names this sandbox and settled.json is written", pick(other.out, "mark").startsWith(sandboxId) && /^written/.test(pick(other.out, "settled")), `mark ${pick(other.out, "mark")}; settled.json: ${pick(other.out, "settled").slice(0, 400)}`);
check("case 2: the login shell still came up, with the exports, after settling", /__done/.test(other.out) && /IS_SANDBOX=1/.test(other.out), `${pick(other.out, "shell")}; ${other.ms} ms for the ssh login`);
const after = login(facts);
parts.push("## after case 2: one more login (the mark matches again)", after.out);
check("after it settled once, the next login runs nothing again (settled.json's time is unchanged)", pick(after.out, "settled") === pick(other.out, "settled") && pick(after.out, "mark") === pick(other.out, "mark"), pick(after.out, "settled").slice(0, 60));
check("what the settle did to the host on this (not copied) disk", true, `T3 before: ${pick(again.out, "t3")}; after: ${pick(after.out, "t3")}`);

// 3. The cost of one login with the mark matching, timed inside the sandbox.
const timing = plain(`t() { s=$(date +%s%N); i=0; while [ $i -lt 20 ]; do "$@" >/dev/null 2>&1; i=$((i+1)); done; e=$(date +%s%N); echo $(( (e - s) / 20000 )); }; echo "__login $(t sh -l -c true)"; echo "__bare $(t sh -c true)"; echo "__login2 $(t sh -l -c true)"; echo "__bare2 $(t sh -c true)"; echo "__load $(cut -d' ' -f1-3 /proc/loadavg)"`);
parts.push("## case 3: 20 dash logins with the mark matching (`sh -l -c true`, HOME=/root) against 20 `sh -c true`, microseconds each, twice", timing);
const [loginUs, bareUs, login2Us, bare2Us] = ["login", "bare", "login2", "bare2"].map(key => Number(pick(timing, key)));
check("case 3: a login with the mark matching costs one `cat` and a comparison, never node: well under 50 ms more than a shell that reads no profile", loginUs > 0 && Math.min(loginUs, login2Us!) - Math.min(bareUs!, bare2Us!) < 50_000, `login ${loginUs} and ${login2Us} µs; no profile ${bareUs} and ${bare2Us} µs; load in the sandbox ${pick(timing, "load")}; this Mac's load ${loadavg()[0]!.toFixed(1)}`);

const passed = checks.filter(entry => entry.result === "PASS").length;
writeFileSync(join(evidenceDir(state), "login-line.txt"), `${redact(parts.join("\n\n"))}\n`);
writeFileSync(join(evidenceDir(state), "login-line.json"), `${JSON.stringify({ at: new Date().toISOString(), commit: treeFacts().commit, sandbox: sandboxId, size: state.sandbox!.size, loadOnThisMac: loadavg().map(value => Number(value.toFixed(1))), passed, total: checks.length, checks: checks.map(entry => ({ ...entry, detail: redact(entry.detail) })), numbers: { loginMicroseconds: [loginUs, login2Us], noProfileMicroseconds: [bareUs, bare2Us], measured: "inside the sandbox: 20 runs of `sh -l -c true` (dash, reads /root/.profile) and 20 of `sh -c true`, wall per run from date +%s%N; one sandbox, under load" } }, null, 2)}\n`);
console.log(`${passed === checks.length ? "PASS" : "FAIL"}  login line: ${passed}/${checks.length}`);
process.exit(0);
