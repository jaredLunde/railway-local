// What the daemon counts as work, read as it is and saved as it is read: `/alive` (asking it is not work) every few
// seconds for a stretch, each reading appended to a file the moment it comes back, with the daemon's `/host` and the
// process tree under the host's server at the first and the last reading.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/door-a/alive.ts --label s1 --seconds 200 --every 20 --out idle-host.alive.txt [--sandbox <id>] [--note "…"]
import { appendFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { aimAtRaildev, evidenceDir, execInSandbox, loadState, option, redact, sleep } from "./lib.ts";

const state = loadState(option("--label", "s1"));
const sandboxId = option("--sandbox", state.sandbox!.id);
const seconds = Number(option("--seconds", "200"));
const every = Number(option("--every", "20"));
const file = join(evidenceDir(state), option("--out", "alive.txt"));
const put = (line: string): void => {
  appendFileSync(file, `${redact(line)}\n`);
  console.log(redact(line));
};
await aimAtRaildev();
const ask = (routes: string[]): string => `cd /work/${state.slug} && node --experimental-strip-types --disable-warning=ExperimentalWarning --input-type=module -e 'const { requestServer } = await import("/opt/rlocal/src/apply-client.ts"); for (const r of ${JSON.stringify(routes)}) { const a = await requestServer(process.cwd() + "/.railway/local", r, {}, "alive-" + Date.now()); const y = a?.reply ?? null; console.log("__" + r.slice(1) + " " + JSON.stringify(r === "/host" ? y?.host ?? null : r === "/state" ? { clients: y?.clients ?? null, sessionAsks: y?.sessionAsks ?? null, session: y?.alive?.session ?? null } : y)); }' 2>&1 | tail -n ${routes.length}`;
const tree = `S=$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync("/root/.t3/userdata/server-runtime.json","utf8")).pid)}catch{}'); echo "__tree under T3's server (pid $S), as ps -o pid,ppid,etime,command:"; ps -eo pid,ppid,etime,command | awk -v s="$S" 'NR==1 || $1==s || $2==s || /claude|mcp\\/server|read -r|keeper/' | grep -v ' awk ' | cut -c1-170`;
put(`# ${new Date().toISOString()} sandbox ${sandboxId}; ${option("--note", "")}; every ${every} s for ${seconds} s; Mac load ${loadavg().map(value => value.toFixed(1)).join(" ")}`);
const began = Date.now();
let reading = 0;
while (Date.now() - began <= seconds * 1000 + 500) {
  const first = reading === 0;
  const ran = await execInSandbox(state, `echo "__at $(date -u +%T)"; ${ask(first ? ["/alive", "/host", "/state"] : ["/alive"])}${first ? `; ${tree}` : ""}`, 60_000, sandboxId);
  reading += 1;
  put(`reading ${reading}, +${Math.round((Date.now() - began) / 1000)} s: ${ran.output.trim().split("\n").join(first ? "\n  " : " | ")}`);
  await sleep(Math.max(0, every * 1000 - ((Date.now() - began) % (every * 1000))));
}
const last = await execInSandbox(state, `echo "__at $(date -u +%T)"; ${ask(["/alive", "/host", "/state"])}; ${tree}`, 60_000, sandboxId);
put(`last, +${Math.round((Date.now() - began) / 1000)} s:\n  ${last.output.trim().split("\n").join("\n  ")}`);
process.exit(0);
