// Takes or releases the shared T3 harness lock for a door-A run (as `thread`), recording it in the run's state.
//   node --experimental-strip-types test/door-a/lock.ts take|release --label gate [--why "…"]
import { loadState, option, release, saveState, takeThreadLock } from "./lib.ts";

const state = loadState(option("--label", "gate"));
state.held ??= {};
if (process.argv[2] === "take") {
  if (!state.held.lock) state.held.lock = await takeThreadLock(option("--why", "a door-A thread in the sandbox and the isolated desktop app"));
  saveState(state);
  console.log(`holding ${state.held.lock}`);
} else {
  release(state.held.lock);
  delete state.held.lock;
  saveState(state);
  console.log("released");
}
process.exit(0);
