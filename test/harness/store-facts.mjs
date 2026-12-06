// Runs INSIDE a sandbox, in the project directory (the sweep harness sends it and runs `node <file> <mode> <tag>`).
// After the workspace daemon owner's scripts for the freeze runs (seal-freeze-2), with the store containers found by
// name instead of hard-coded, so a slice without a cache or a bucket says "absent" and is compared as absent.
//   mark <tag>   writes a marker into every store there is: a Postgres row, a Redis key, a bucket object.
//   read <tag>   one JSON line: the stores (the marker of <tag>, rows, checksums, how Postgres started), git, the
//                containers' start times and pids, the daemon's own environment for RLOCAL_SEAL. With a third
//                argument: `check` adds `rlocal check`'s count, asked FIRST, before the dump and the fsck load the
//                machine, with the time it was asked; one that fails is asked once more 30 s later and both are
//                kept. `light` leaves out what loads the machine (the dump, git fsck), for a read made just before
//                a timed command.
// No secret is printed: passwords are read inside the store's own container and never echoed.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const [mode, tag = "none", extra] = process.argv.slice(2);
if (!/^[a-z0-9-]+$/.test(tag)) throw new Error("the tag is letters, digits and dashes");
const sh = (command, timeout = 120_000) => {
  try {
    return execSync(command, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout, maxBuffer: 64 * 1024 * 1024 }).trim();
  } catch (error) {
    return `FAILED: ${String(error.stderr || error.message).trim().split("\n").pop()}`;
  }
};
const names = sh(`docker ps --format '{{.Names}}'`).split("\n").filter(Boolean);
const find = pattern => names.find(name => pattern.test(name));
const db = find(/-(db|postgres|pg)-\d+$/);
const cache = find(/-(cache|redis|valkey)-\d+$/);
const storage = find(/-storage-\d+$/);
const psql = sql => sh(`docker exec ${db} sh -c 'psql -U "\${POSTGRES_USER:-postgres}" -d "\${POSTGRES_DB:-postgres}" -qAtc "${sql}"'`);
// The password only when the container has one: with an empty one a scan is refused ("AUTH failed") though a get answers.
const AUTH = `[ -z "\${REDIS_PASSWORD:-}" ] || export REDISCLI_AUTH="$REDIS_PASSWORD";`;
const redis = command => sh(`docker exec ${cache} sh -c '${AUTH} redis-cli ${command}'`);
const q = text => `'"'"'${text}'"'"'`;

if (mode === "mark") {
  const out = { mode, tag, at: new Date().toISOString() };
  out.db = db ? psql(`create table if not exists freeze_proof (at timestamptz, note text); insert into freeze_proof values (now(), ${q(tag)}); select count(*) from freeze_proof where note = ${q(tag)}`) : "absent";
  out.cache = cache ? redis(`set freeze_proof_${tag} written-just-before-the-seal`) : "absent";
  out.bucket = storage ? sh(`docker exec ${storage} sh -c 'b=$(ls /data | head -n 1); [ -n "$b" ] && echo written-just-before-the-seal > /data/$b/freeze-proof-${tag}.txt && echo $b/freeze-proof-${tag}.txt'`) : "absent";
  console.log(JSON.stringify(out));
} else {
  const out = { mode: "read", tag, at: new Date().toISOString(), sandbox: process.env.RAILWAY_SANDBOX_ID };
  if (extra === "check") {
    // Before anything that loads the machine: a check that times out beside a dump says nothing of the routes.
    const ask = () => sh("NO_COLOR=1 /opt/rlocal/bin/rlocal check 2>&1 | grep -E '✗|checks (passed|failed)' | cut -c1-200 | head -6", 240_000);
    const passed = text => /(\d+) of \1 checks passed/.test(text) && !text.includes("✗");
    out.checkAt = new Date().toISOString();
    out.check = ask();
    out.checkEndedAt = new Date().toISOString();
    if (!passed(out.check)) {
      sh("sleep 30");
      out.checkAgainAt = new Date().toISOString();
      out.checkAgain = ask();
    }
  }
  out.db = !db
    ? { absent: true }
    : {
        name: db,
        answers: psql("select 1"),
        marker: psql(`select count(*) from freeze_proof where note = ${q(tag)}`),
        proofRows: psql("select count(*) from freeze_proof"),
        tables: psql("select count(*) from information_schema.tables where table_schema = chr(112)||chr(117)||chr(98)||chr(108)||chr(105)||chr(99)"),
        // The data as inserts, less what differs between two dumps of the same data (comments, session settings, the restrict token).
        dump: extra === "light" ? "not read (light)" : sh(`docker exec ${db} sh -c 'pg_dump -U "\${POSTGRES_USER:-postgres}" -d "\${POSTGRES_DB:-postgres}" --data-only --inserts 2>/dev/null | grep -v "^--\\|^SET\\|^SELECT pg_catalog.set_config\\|restrict" > /tmp/.sweep-dump; sha256sum < /tmp/.sweep-dump | cut -c1-16; grep -c "^INSERT" /tmp/.sweep-dump; rm -f /tmp/.sweep-dump'`, 300_000).replace("\n", " inserts="),
        // How this Postgres started, by its own log: after a freeze a copy's database was never shut down, so it recovers.
        started: sh(`docker logs ${db} 2>&1 | grep -iE "database system was|redo (starts|done|is not required)|automatic recovery|not properly shut down|ready to accept" | tail -6 | cut -c1-160`),
      };
  out.cache = !cache
    ? { absent: true }
    : {
        name: cache,
        answers: redis("ping"),
        keys: redis("dbsize"),
        marker: redis(`get freeze_proof_${tag}`),
        sum: sh(`docker exec ${cache} sh -c '${AUTH} for k in $(redis-cli --scan --pattern "freeze_proof_*" | sort); do echo "$k=$(redis-cli get $k)"; done | sha256sum | cut -c1-16'`),
      };
  out.bucket = !storage
    ? { absent: true }
    : {
        name: storage,
        marker: sh(`docker exec ${storage} sh -c 'find /data -type f -name "freeze-proof-${tag}.txt" | wc -l'`),
        files: sh(`docker exec ${storage} sh -c 'find /data -type f -name "freeze-proof-*" | wc -l'`),
        sum: sh(`docker exec ${storage} sh -c 'find /data -type f -name "freeze-proof-*" | sort | xargs sha256sum 2>/dev/null | sha256sum | cut -c1-16'`),
      };
  // The repository: every object reachable and sound, and the working tree as git sees it.
  out.git = {
    fsck: extra === "light" ? "not read (light)" : sh("git fsck --full >/tmp/.sweep-fsck 2>&1; echo $?; grep -v '^dangling \\|^Checking \\|^$' /tmp/.sweep-fsck | head -3; rm -f /tmp/.sweep-fsck", 300_000),
    status: sh("git status --porcelain >/tmp/.sweep-status 2>&1; echo $?; wc -l < /tmp/.sweep-status | tr -d ' '; sort /tmp/.sweep-status | sha256sum | cut -c1-16; rm -f /tmp/.sweep-status"),
    head: sh("git rev-parse --short HEAD"),
    branch: sh("git symbolic-ref --short HEAD"),
  };
  // The workload's processes: a container that was frozen and thawed keeps its start time and its pid. A fifth word
  // says which are jobs (run to completion by a schedule: the cron label), which are not "the same processes".
  out.containers = sh(`docker ps -a --format '{{.Names}}' | grep -v -- '-railway-router-' | sort | while read -r n; do docker inspect -f '{{.Name}} {{.State.Status}} {{.State.StartedAt}} {{.State.Pid}} {{if index .Config.Labels "dev.railway.local.cron"}}job{{else}}-{{end}}' "$n"; done | tr '\\n' ';'`);
  // The daemon's own environment: whether a seal kind was forced on it (RLOCAL_SEAL's word if it is set: stop or freeze, nothing secret).
  try {
    const pid = JSON.parse(readFileSync(".railway/local/apply-server.json", "utf8")).pid;
    out.daemon = { pid, sealInEnv: readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(entry => entry.startsWith("RLOCAL_SEAL=")).map(entry => entry.slice("RLOCAL_SEAL=".length)) };
  } catch (error) {
    out.daemon = { error: String(error).slice(0, 160) };
  }
  console.log(JSON.stringify(out));
}
