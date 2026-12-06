// Reads files off a reaped sandbox's teardown capture WITHOUT resuming it the product's way: `railway_up resume=`
// starts the counted session (`rlocal alive`), which rewrites alive.pid and deletes alive.ended.json, and a daemon
// started on a copy clears keep.json and host.json. Here a bare sandbox is created from the capture (no name, no
// capture of its own, nothing started in it), one exec reads the files, and it is destroyed by id and seen gone.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/door-a/peek-capture.ts --label gate --source <sandbox id> --out <file>
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { aimAtRaildev, destroyAll, evidenceDir, execInSandbox, loadState, option, saveState, sleep } from "./lib.ts";

const state = loadState(option("--label", "gate"));
const source = option("--source", "");
const outFile = join(evidenceDir(state), option("--out", `capture-${source.slice(0, 8)}.disk.txt`));
await aimAtRaildev();
const { createSandbox, liveSandboxes, listCaptures } = await import("../../src/raildev.ts");
const capture = (await listCaptures(state.environmentId!)).find(row => row.key === `teardown.${source}` || row.sourceSandboxId === source);
if (!capture) {
  console.log(`no capture of ${source}`);
  process.exit(1);
}
const began = Date.now();
const made = await createSandbox({ environmentId: state.environmentId!, idleTimeoutMinutes: 10, template: capture.key, volumes: [] });
state.created.push(made.id);
saveState(state);
console.log(`created ${made.id} from ${capture.key}`);
let status = made.status;
for (let attempt = 0; attempt < 120 && status !== "RUNNING"; attempt += 1) {
  await sleep(5000);
  status = (await liveSandboxes(state.environmentId!).catch(() => [])).find(box => box.id === made.id)?.status ?? status;
}
const local = `/work/${state.slug}/.railway/local`;
const command = [
  `echo "## read at $(date -u +%FT%TZ) from a bare sandbox started from ${capture.key}; nothing of rlocal or T3 was started in it"`,
  `echo "## processes of rlocal, t3, claude, keeper:"; ps -eo pid,etime,args | grep -E '[r]local|[t]3 serve|[c]laude|[k]eeper' | cut -c1-200; echo "(end)"`,
  `echo "## ls -la --time-style=full-iso ${local}"; ls -la --time-style=full-iso ${local}`,
  ...["alive.pid", "alive.ended.json", "workspace/keep.json", "workspace/host.json"].map(file => `echo "## ${file}:"; cat ${local}/${file} 2>&1; echo`),
  `echo "## keeper.log:"; cat /root/.t3/door-a/keeper.log 2>&1`,
  `echo "## keeper.pid:"; cat /root/.t3/door-a/keeper.pid 2>&1; echo; ls -la --time-style=full-iso /root/.t3/door-a/`,
  `echo "## last lines of the daemon's log(s):"; for f in ${local}/*.log; do echo "# $f"; tail -15 "$f" | cut -c1-300; done`,
  `echo "## runs with completed_at null:"; node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/root/.t3/userdata/statev2.sqlite",{readOnly:true});console.log(JSON.stringify(d.prepare("select run_id,status,requested_at,completed_at from orchestration_v2_projection_runs order by requested_at desc limit 4").all()))' 2>&1 | cut -c1-900`,
  `echo "## newest files on the disk (the last moments before the reap):"; find /root/.t3 /work/${state.slug}/.railway/local -type f -printf '%TY-%Tm-%TdT%TH:%TM:%TS %p\\n' 2>/dev/null | sort | tail -12`,
].join("\n");
const read = await execInSandbox(state, command, 90_000, made.id);
writeFileSync(outFile, `${read.output}\n`);
console.log(read.output.slice(0, 6000));
const { left, captures } = await destroyAll(state, [made.id]);
console.log(`destroyed ${made.id}: still listed ${JSON.stringify(left)}, captures of it ${JSON.stringify(captures)}; ${Math.round((Date.now() - began) / 1000)} s in all; status at read ${status}; wrote ${outFile}`);
process.exit(0);
