// Runs INSIDE the sandbox, beside T3's server (started by the door's host script; no laptop is needed for it).
// The workspace daemon cannot see an agent that is thinking: the model is waiting on the network, no CPU time
// advances and no file changes. T3's server does know: its own state (~/.t3/userdata/statev2.sqlite, read-only
// here) has one row per run in orchestration_v2_projection_runs, with completed_at null while the run is in flight.
// While any run is in flight and the server's process is alive, this renews a short explicit hold on the daemon
// (`POST /keep { minutes: 2 }` every 20 s); when the last run ends it ends the hold (`/keep { minutes: 0 }`), so the
// sandbox's ordinary lifetime applies again. A hold someone else set for longer is left alone.
//
//   node --experimental-strip-types keeper.mjs <workspace dir> [t3 base dir]
import { appendFileSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const [workspace = process.cwd(), base = "/root/.t3"] = process.argv.slice(2);
const { requestServer } = await import("/opt/rlocal/src/apply-client.ts");
const stateDir = `${workspace}/.railway/local`;
const HOLD_MINUTES = 2;
const EVERY_MS = 20_000;
const MAX_RUN_HOURS = 6;
const log = text => appendFileSync(`${base}/door-a/keeper.log`, `${new Date().toISOString()} ${text}\n`);
const ask = async (route, body) => (await requestServer(stateDir, route, body, `keeper-${Date.now()}`))?.reply;

function serverAlive() {
  try {
    process.kill(JSON.parse(readFileSync(`${base}/userdata/server-runtime.json`, "utf8")).pid, 0);
    return true;
  } catch {
    return false;
  }
}

function runsInFlight() {
  const db = new DatabaseSync(`${base}/userdata/statev2.sqlite`, { readOnly: true });
  try {
    const since = new Date(Date.now() - MAX_RUN_HOURS * 3_600_000).toISOString();
    return db.prepare("select run_id, status from orchestration_v2_projection_runs where completed_at is null and requested_at > ?").all(since);
  } finally {
    db.close();
  }
}

let mine; // the `until` of the hold this process last set
let said = "";
log(`started, pid ${process.pid}, workspace ${workspace}`);
for (;;) {
  try {
    const runs = serverAlive() ? runsInFlight() : [];
    const kept = (await ask("/keep", {}))?.kept;
    const theirs = kept && kept.until !== mine && Date.parse(kept.until) > Date.now() + HOLD_MINUTES * 60_000;
    if (runs.length && !theirs) mine = (await ask("/keep", { minutes: HOLD_MINUTES }))?.kept?.until;
    else if (!runs.length && mine && kept?.until === mine) {
      await ask("/keep", { minutes: 0 });
      mine = undefined;
    } else if (!runs.length) mine = undefined;
    const now = runs.length ? `holding: ${runs.length} run(s) in flight (${runs.map(run => run.status).join(", ")})${theirs ? "; a longer hold is already in force" : ""}` : "idle: no run in flight";
    if (now !== said) log((said = now));
  } catch (error) {
    const now = `error: ${error?.message ?? error}`;
    if (now !== said) log((said = now));
  }
  await new Promise(resolve => setTimeout(resolve, EVERY_MS));
}
