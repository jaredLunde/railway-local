// "Production is never written", at the network: a sandbox made in an environment cannot reach that environment.
//
// A sandbox with a public address is created PRIVATE (the platform refuses public domains on an ISOLATED one), which
// puts it on the environment's private network. This harness brings an api-only slice of the real app up in ONE
// sandbox in the production fixture's environment, twice (first with db on a copy-on-write fork of production's
// volume, then with db left out of the slice), and asserts from the machine and from inside the slice's network:
//
//   - production's private names (db, api, the services left out) do not resolve in the slice's containers;
//   - production's private addresses (as the environment's own resolver gives them) accept no connection, by IPv4
//     or IPv6, from the machine or from a container; and the probe is not vacuous: with the guard lifted for one
//     TCP connect (no byte sent), the same address accepts;
//   - the slice's own references work (api reaches ITS db, on the fork's real rows; a write there stays there);
//   - the sandbox's public address serves the sandbox, and answers 5xx, never production, when its api is stopped;
//   - internet egress works (a registry over HTTPS, a public name);
//   - a service left out of the slice that the api references fails closed, and plan and check say so;
//   - `rlocal check` inside reports all of it as passed Isolation checks;
//   - the fixture's counts and checksums are unchanged.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/harness/isolation.ts [--keep] [--size medium]
//
// Creates one sandbox and destroys it. Never writes to the fixture project.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { destroySandbox } from "../../src/raildev.ts";
import { REPO, cleanup, domainOf, httpsGet, inside, newRun, option, recordOf, stage } from "../loops/lib.ts";
import type { Stage } from "../loops/lib.ts";

const run = newRun("isolation");
const RLOCAL = join(REPO, "bin", "rlocal");
const LOGS = join(REPO, "test", ".tmp", "isolation");
const SIZE = option("--size", "medium");

interface Ran {
  status: number;
  output: string;
  seconds: number;
}
function cli(cwd: string, args: string[], name: string, timeoutMs = 25 * 60_000): Promise<Ran> {
  mkdirSync(LOGS, { recursive: true });
  const began = Date.now();
  return new Promise(resolve => {
    const child = spawn(RLOCAL, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: Object.fromEntries(Object.entries({ ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: "" }).filter(([name]) => name !== "FORCE_COLOR")) });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", chunk => (output += chunk));
    child.stderr.on("data", chunk => (output += chunk));
    child.on("close", code => {
      clearTimeout(timer);
      writeFileSync(join(LOGS, `${name}.log`), run.redact(output));
      resolve({ status: code ?? 1, output, seconds: Math.round((Date.now() - began) / 100) / 10 });
    });
  });
}

interface CheckRow {
  group: string;
  ok: boolean;
  subject: string;
  what: string;
  target: string;
  detail: string;
}
const rowsOf = (output: string): CheckRow[] => {
  try {
    return JSON.parse(output.slice(output.indexOf("["), output.lastIndexOf("]") + 1)) as CheckRow[];
  } catch {
    return [];
  }
};

/** `key=value` lines a probe script printed. */
const facts = (output: string): Record<string, string> => Object.fromEntries([...output.matchAll(/^([\w.:-]+)=(.*)$/gm)].map(match => [match[1]!, match[2]!.trim()]));

// What production looks like from the machine: the environment's own resolver still answers the MACHINE (it is how
// it finds the registry), so these are production's real private addresses. Each is tried on its service's port.
const MACHINE_PROBE = `
t() { timeout 4 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null && echo open || echo closed; }
for s in db api cache web worker; do echo "prod.$s=$(getent ahosts $s.railway.internal | awk '{print $1}' | sort -u | tr '\\n' ' ')"; done
API=$(docker ps --format '{{.Names}}' | grep -- '-api-1$' | head -1)
echo "apiContainer=$API"
PORT=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$API" 2>/dev/null | sed -n 's/^PORT=//p' | head -1); PORT=\${PORT:-8080}
echo "apiPort=$PORT"
for a in $(getent ahosts db.railway.internal | awk '{print $1}' | sort -u); do echo "machine.db.$a=$(t $a 5432)"; done
for a in $(getent ahosts api.railway.internal | awk '{print $1}' | sort -u); do echo "machine.api.$a=$(t $a $PORT)"; done
echo "machine.dbname=$(t db.railway.internal 5432)"
echo "machine.registry=$(curl -s -o /dev/null -m 15 -w '%{http_code}' https://registry-1.docker.io/v2/)"
echo "guard=$(nft list table inet rlocal_guard 2>/dev/null | grep -c reject)"
echo "resolv=$(grep -v '^#' /etc/resolv.conf | tr -s '\\t\\n' ' ')"
`;

/** The same, from inside the slice's network: joined to the api's container when it runs, else on the project's network with the resolvers its containers get. */
const containerProbe = (addresses: { db: string[]; api: string[] }, apiPort: string, names: string[]): string => `
API=$(docker ps --format '{{.Names}}' | grep -- '-api-1$' | head -1)
if [ -n "$API" ]; then NET="--network container:$API"; else NET="--network $(docker network ls --format '{{.Name}}' | grep '_default$' | head -1) --dns 8.8.8.8 --dns 1.1.1.1"; fi
echo "joined=$NET"
docker run --rm $NET busybox:1.36 sh -c '
  r() { ping -c 1 -W 1 $1 2>&1 | grep -q "bad address" && echo "no such host" || echo "resolves $(ping -c 1 -W 1 $1 2>&1 | sed -n "1s/.*(\\(.*\\)).*/\\1/p")"; }
  ${names.map(name => `echo "ct.name.${name}=$(r ${name})"`).join("; ")}
  ${addresses.db.map(address => `echo "ct.db.${address}=$(nc -z -w 4 ${address} 5432 2>/dev/null && echo open || echo closed)"`).join("; ")}
  ${addresses.api.map(address => `echo "ct.api.${address}=$(nc -z -w 4 ${address} ${apiPort} 2>/dev/null && echo open || echo closed)"`).join("; ")}
  echo "ct.internet=$(nc -z -w 6 1.1.1.1 443 2>/dev/null && echo open || echo closed)"
  echo "ct.publicname=$(r example.com)"
  echo "ct.resolv=$(grep -v "^#" /etc/resolv.conf | tr -s "\\t\\n" " ")"
' 2>&1 | grep -E '^ct\\.'
DB=$(docker ps --format '{{.Names}}' | grep -- '-db-1$' | head -1)
echo "dbContainer=$DB"
[ -n "$DB" ] && echo "dbContainerIp=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$DB")"
echo probe_done
`;

let staged: Stage | undefined;
const created: string[] = [];

async function main(): Promise<void> {
  staged = await stage(run, "isolation");
  if (!staged) return;
  const { copy, facts: fixture } = staged;
  const project = copy.project;
  const where = ["--target", "raildev"];
  const here = ["--railway-project", fixture.projectId, "--railway-environment", fixture.environmentId];
  const seedUsers = fixture.postgres.seed.users!.count;

  // ---- 1. api on a fork of production's db ---------------------------------------------------------
  const up = await cli(project, ["sandbox", "up", ...where, ...here, "--size", SIZE, "--volume", "db=fork", "--only", "api", "--no-watch"], "1-up-forked");
  const saved = recordOf(project);
  if (saved?.id) created.push(saved.id);
  if (!run.check("forked: an api-only slice comes up in a new sandbox in production's environment, db on a fork of production's volume", up.status === 0 && Boolean(saved?.volumes?.db), `exit ${up.status} in ${up.seconds}s; sandbox ${saved?.id?.slice(0, 8)} ${saved?.size?.cpu} vCPU; ${run.oneLine(up.output.split("\n").filter(line => /Ready in|FAILED|rror/.test(line)).join(" | "), 200)}`)) return;
  run.check("forked: bring-up says the environment's services are unreachable from this sandbox", /isolation\s+the environment's services are unreachable from this sandbox/.test(up.output), run.oneLine(up.output.split("\n").find(line => /isolation/.test(line)) ?? "no isolation line", 200));
  const box = inside(project, saved!, fixture);

  const machine = facts((await box.sh(MACHINE_PROBE, 120_000)).output);
  const prod = { db: (machine["prod.db"] ?? "").split(" ").filter(Boolean), api: (machine["prod.api"] ?? "").split(" ").filter(Boolean) };
  run.note("production's private addresses, as the environment's resolver gives them to the machine", { db: prod.db, api: prod.api, cache: machine["prod.cache"], web: machine["prod.web"], worker: machine["prod.worker"], machineResolver: machine.resolv });
  run.check("the sandbox IS on the environment's private network (its resolver knows production's db and api, IPv4 and IPv6): the guard is what isolates it", prod.db.some(address => address.includes(":")) && prod.db.some(address => !address.includes(":")) && prod.api.length > 0 && /railway\.internal/.test(machine.resolv ?? ""), `db ${prod.db.join(", ")}; api ${prod.api.join(", ")}`);
  run.check("guard: the nftables table is in the machine's kernel, rejecting both private ranges", machine.guard === "2", `${machine.guard} reject rule(s)`);
  const machineTried = Object.entries(machine).filter(([name]) => /^machine\.(db|api)\./.test(name));
  run.check("machine: production's db and api addresses accept no connection from the machine, by IPv4 or IPv6, nor by name", machineTried.length >= 3 && machineTried.every(([, state]) => state === "closed") && machine["machine.dbname"] === "closed", machineTried.map(([name, state]) => `${name.replace("machine.", "")} ${state}`).join("; ") + `; db.railway.internal:5432 ${machine["machine.dbname"]}`);
  run.check("machine: internet egress works (the Docker registry over HTTPS)", machine["machine.registry"] === "401", `GET https://registry-1.docker.io/v2/ → ${machine["machine.registry"]} (401 is the registry asking for a token)`);

  const OFF = ["web.railway.internal", "worker.railway.internal", "web", "unfurl.railway.internal"];
  const ranContainer = await box.sh(containerProbe(prod, machine.apiPort ?? "8080", ["db.railway.internal", "api.railway.internal", ...OFF]), 180_000);
  const container = facts(ranContainer.output);
  run.note("the slice's network", { joined: container.joined, resolvers: container["ct.resolv"] });
  run.check("container: the private names of services left out of the slice do not resolve inside the api's network", ranContainer.output.includes("probe_done") && OFF.every(name => container[`ct.name.${name}`] === "no such host"), OFF.map(name => `${name}: ${container[`ct.name.${name}`]}`).join("; "));
  const ownDb = (container.dbContainerIp ?? "").trim().split(" ");
  const resolvedDb = /^resolves (.+)$/.exec(container["ct.name.db.railway.internal"] ?? "")?.[1] ?? "";
  run.check("container: db.railway.internal resolves to THIS sandbox's db container, not to production's db", Boolean(resolvedDb) && ownDb.includes(resolvedDb) && !prod.db.includes(resolvedDb), `resolves ${resolvedDb}; the sandbox's db container is ${ownDb.join(", ")}; production's db is ${prod.db.join(", ")}`);
  const containerTried = Object.entries(container).filter(([name]) => /^ct\.(db|api)\./.test(name));
  run.check("container: production's db and api addresses accept no connection from inside the slice's network, by IPv4 or IPv6", containerTried.length >= 3 && containerTried.every(([, state]) => state === "closed"), containerTried.map(([name, state]) => `${name.replace("ct.", "")} ${state}`).join("; "));
  run.check("container: internet egress works from the slice's network (a public address, a public name)", container["ct.internet"] === "open" && /^resolves/.test(container["ct.publicname"] ?? ""), `1.1.1.1:443 ${container["ct.internet"]}; example.com ${container["ct.publicname"]}`);

  // The probe can tell: one TCP connect to production's db with the guard lifted (nothing is sent), then the guard back.
  const v4 = prod.db.find(address => !address.includes(":")) ?? prod.db[0]!;
  const control = facts((await box.sh(`nft list table inet rlocal_guard > /tmp/rlocal-guard.nft && nft delete table inet rlocal_guard && echo "lifted=$(timeout 4 bash -c 'exec 3<>/dev/tcp/${v4}/5432' 2>/dev/null && echo open || echo closed)"; nft -f /tmp/rlocal-guard.nft; echo "restored=$(nft list table inet rlocal_guard 2>/dev/null | grep -c reject)"; echo "after=$(timeout 4 bash -c 'exec 3<>/dev/tcp/${v4}/5432' 2>/dev/null && echo open || echo closed)"`, 60_000)).output);
  run.check("control: the probe is not vacuous. With the guard lifted for one TCP connect, production's db accepts; with it back, it does not", control.lifted === "open" && control.restored === "2" && control.after === "closed", `guard lifted: ${v4}:5432 ${control.lifted}; guard restored (${control.restored} reject rules): ${control.after}`);

  // The slice's own references: the api reads ITS db, and that db holds production's rows.
  const users = await box.sql("select count(*) from users");
  run.check("own references: the sandbox's db holds production's rows (the fork)", users.last === String(seedUsers), `${users.last} users (production: ${seedUsers})`);
  const wrote = await box.sql("create table if not exists isolation_harness (id int primary key); insert into isolation_harness values (1) on conflict do nothing; select count(*) from isolation_harness");
  run.check("own references: a write in the sandbox lands in the sandbox's fork", wrote.last === "1", wrote.last);
  const apiUrl = `https://${domainOf(recordOf(project), "api")}`;
  const health = httpsGet(`${apiUrl}/health`);
  run.check("public address: the sandbox's api answers over its own HTTPS domain", health.status === 200, `GET ${apiUrl}/health → ${health.status}`);

  const checked = await cli(project, ["sandbox", "exec", ...where, "check", "--json"], "1-check-forked", 10 * 60_000);
  const rows = rowsOf(checked.output);
  const isolationRows = rows.filter(row => row.group === "Isolation");
  run.check("rlocal check (inside): every check passes, the api's reference to its own db included", checked.status === 0 && rows.length > 0 && rows.every(row => row.ok) && rows.some(row => row.group === "Reference" && row.subject === "api" && /db\.railway\.internal/.test(row.target)), `exit ${checked.status}; ${rows.filter(row => row.ok).length}/${rows.length} passed; ${run.oneLine(rows.filter(row => !row.ok).map(row => `${row.group} ${row.subject} ${row.what}: ${row.detail}`).join(" | "), 200)}`);
  run.check("rlocal check (inside): isolation is a passed check, not prose: the guard, and production's private addresses refusing from here", isolationRows.some(row => row.what === "network guard" && row.ok) && isolationRows.some(row => /private address/.test(row.what) && row.ok && /^refused from the machine and from the slice's network/.test(row.detail)), run.oneLine(isolationRows.map(row => `${row.ok ? "ok" : "FAIL"} ${row.subject} ${row.what} → ${row.target} (${row.detail})`).join(" | "), 500));

  // The leak as it was found: with the sandbox's own api stopped, its public address must not be answered by production's api.
  const stopped = await box.sh(`docker stop $(docker ps --format '{{.Names}}' | grep -- '-api-') >/dev/null 2>&1; sleep 2; docker ps --format '{{.Names}}' | grep -c -- '-api-' || true`, 120_000);
  const whileDown = httpsGet(`${apiUrl}/health`);
  const statusDown = httpsGet(`${apiUrl}/api/status`);
  const restarted = await box.sh(`docker start $(docker ps -a --format '{{.Names}}' | grep -- '-api-[0-9]*$') >/dev/null 2>&1; echo started`, 180_000);
  run.check("public address: with the sandbox's own api stopped, its address answers 5xx, not production's api", stopped.output.trim().endsWith("0") && whileDown.status >= 500 && statusDown.status >= 500 && !/prod/i.test(statusDown.body), `api containers running: ${stopped.output.trim().split("\n").pop()}; /health → ${whileDown.status}; /api/status → ${statusDown.status} ${run.oneLine(statusDown.body, 80)}`);
  let back = { status: 0 } as ReturnType<typeof httpsGet>;
  for (let attempt = 0; attempt < 30 && back.status !== 200; attempt += 1) {
    back = httpsGet(`${apiUrl}/health`);
    if (back.status !== 200) await new Promise(resolve => setTimeout(resolve, 3000));
  }
  run.check("public address: started again, the sandbox's api answers again", restarted.output.includes("started") && back.status === 200, `/health → ${back.status}`);

  // ---- 2. the same sandbox, db left out of the slice ------------------------------------------------
  const without = await cli(project, ["sandbox", "up", ...where, "--only", "api", "--without", "db", "--no-watch"], "2-up-without-db", 15 * 60_000);
  run.note("without db: what bringing the api up with its database left out did", `exit ${without.status} in ${without.seconds}s; ${run.oneLine(without.output.split("\n").filter(line => /Ready in|FAILED|failed|unhealthy|not ready/i.test(line)).join(" | "), 300)}`);
  run.check("without db: the plan says, by name, that the api references db, that db is off in this slice, and that it will not resolve", /api\s+api references db \([^)]*DATABASE_URL[^)]*\), which is off in this slice: add db to the\s+slice or it will not resolve\. It never reaches the environment's real db\./.test(without.output.replace(/\n\s+/g, " ")), run.oneLine(without.output.split("\n").filter(line => /references db|will not resolve/.test(line)).join(" "), 300));
  const gone = await box.sh(`docker ps --format '{{.Names}}' | grep -c -- '-db-1$' || true`);
  run.check("without db: no db container runs in the sandbox", gone.output.trim().endsWith("0"), `${gone.output.trim().split("\n").pop()} db container(s)`);

  const container2 = facts((await box.sh(containerProbe(prod, machine.apiPort ?? "8080", ["db.railway.internal", "db", "api.railway.internal", ...OFF]), 180_000)).output);
  run.note("without db: the slice's network", { joined: container2.joined, resolvers: container2["ct.resolv"] });
  run.check("without db: db.railway.internal (and plain db) does not resolve in the slice's network: the reference fails closed, it does not reach production's db", container2["ct.name.db.railway.internal"] === "no such host" && container2["ct.name.db"] === "no such host", `db.railway.internal: ${container2["ct.name.db.railway.internal"]}; db: ${container2["ct.name.db"]}`);
  const tried2 = Object.entries(container2).filter(([name]) => /^ct\.(db|api)\./.test(name));
  run.check("without db: production's db and api addresses still accept no connection from the slice's network", tried2.length >= 3 && tried2.every(([, state]) => state === "closed"), tried2.map(([name, state]) => `${name.replace("ct.", "")} ${state}`).join("; "));
  const machine2 = facts((await box.sh(MACHINE_PROBE, 120_000)).output);
  const machineTried2 = Object.entries(machine2).filter(([name]) => /^machine\.(db|api)\./.test(name));
  run.check("without db: nor from the machine; the guard is still in place and the internet still reachable", machineTried2.length >= 3 && machineTried2.every(([, state]) => state === "closed") && machine2.guard === "2" && machine2["machine.registry"] === "401" && container2["ct.internet"] === "open", `${machineTried2.map(([name, state]) => `${name.replace("machine.", "")} ${state}`).join("; ")}; guard ${machine2.guard}; registry ${machine2["machine.registry"]}; container internet ${container2["ct.internet"]}`);

  const checked2 = await cli(project, ["sandbox", "exec", ...where, "check", "--json"], "2-check-without-db", 10 * 60_000);
  const rows2 = rowsOf(checked2.output).filter(row => row.group === "Isolation");
  const dead = rows2.find(row => row.subject === "api" && /^db\.railway\.internal/.test(row.target));
  run.check("without db: rlocal check reports every isolation check passed, and names the dead reference (api → db, off in this slice)", rows2.length >= 4 && rows2.every(row => row.ok) && Boolean(dead) && /api references db, which is off in this slice: add it or it will not resolve/.test(dead!.detail) && rows2.some(row => /private names/.test(row.what) && /no such host: .*db\.railway\.internal/.test(row.detail)), run.oneLine(rows2.map(row => `${row.ok ? "ok" : "FAIL"} ${row.subject} ${row.what} → ${row.target} (${row.detail})`).join(" | "), 700));
}

let crashed: string | undefined;
try {
  await main();
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  run.check("run reached the end", false, run.oneLine(crashed, 400));
} finally {
  // Destroys the sandbox by id, then runs the fixture's own check: production's counts and checksums are what was recorded.
  await cleanup(run, staged, undefined, created);
  if (staged && !run.keep) for (const id of created) await destroySandbox(id, staged.facts.environmentId).catch(() => {});
}
run.finish({ what: "network isolation of a sandbox from the environment it was made in (API level, no LLM)", slice: "api (db forked, then db left out)", size: SIZE }, crashed);
