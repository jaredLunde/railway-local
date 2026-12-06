// Door A, the end of a run: every door process and the desktop app's isolated instance are signalled by PID, every
// sandbox the run made is destroyed by id and seen gone, the teardown capture each leaves is deleted, the run's SSH
// key is deleted from the raildev account, and the slot or lock the run held is released.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/door-a/down.ts --label gate [--keep-sandboxes]
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aimAtRaildev, alive, deleteSshKey, destroyAll, evidenceDir, flag, killPid, loadState, option, release, saveState, sleep } from "./lib.ts";

const label = option("--label", "gate");
const state = loadState(label);
const out: Record<string, unknown> = {};
for (const [name, door] of Object.entries(state.doors)) {
  out[`door ${name}`] = alive(door.pid) ? (killPid(door.pid), "signalled") : "already gone";
}
if (state.desktop?.pid) out.desktop = alive(state.desktop.pid) ? (killPid(state.desktop.pid), "signalled") : "already gone";
await sleep(1500);
await aimAtRaildev();
if (!flag("--keep-sandboxes")) {
  const { left, captures } = await destroyAll(state);
  out.sandboxes = { asked: state.created, stillListed: left, capturesLeft: captures };
  out.sshKeyDeleted = await deleteSshKey(state);
  release(state.held?.slot);
  release(state.held?.lock);
  state.held = {};
  saveState(state);
  if (state.copy?.temp) rmSync(state.copy.temp, { recursive: true, force: true, maxRetries: 3 });
  rmSync(state.dir, { recursive: true, force: true, maxRetries: 3 });
}
writeFileSync(join(evidenceDir(state), "down.json"), `${JSON.stringify({ at: new Date().toISOString(), ...out }, null, 2)}\n`);
console.log(JSON.stringify(out, null, 2));
process.exit(0);
