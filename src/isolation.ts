import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ROUTER_KEY } from "./plan.ts";

// "Production is never written": what keeps a sandbox off the environment it was made in.
//
// A sandbox with a public address has to be created PRIVATE: the platform's edge routes are derived from private
// network routes, so `sandboxCreate` refuses public domains on an ISOLATED sandbox ("Public domains require PRIVATE
// network isolation"). PRIVATE puts the machine on the ENVIRONMENT's private network: seen live on raildev, from
// the machine and from any container in it, `db.railway.internal` resolved (A 10.x, AAAA fd12:…) and production's
// Postgres accepted the connection, by name and by either address.
//
// So rlocal makes the machine behave as an ISOLATED one for everything it starts:
//
//   1. The guard (this file): an nftables table in the machine that rejects every NEW connection from the machine
//      or from any container (the slice's, a build's, a `docker run`) to the private network's ranges. Replies to
//      connections that came IN are let through, which is all a public address needs. The machine's own resolver
//      lives on that network, so DNS to it (port 53 only) stays open: image pulls, npm and image builds resolve
//      public names through it. The private addresses it can also name are still rejected.
//   2. Names (src/compose.ts): every container gets the resolvers the platform gives an ISOLATED sandbox, so a
//      private name with no container here does not resolve at all. This also holds in the moments after a fork or a
//      template boots, before `rlocal up` has put the guard back (nftables rules do not live on the disk).
//
// Reaching a real service of the environment is something a person asks for by name (--attach-private-network):
// only those services' addresses are let through, and every surface says so.

/** Railway's private network: IPv6 `fd12::/16` (the resolver is fd12::10), and the IPv4 addresses its names also answer with. */
export const PRIVATE_RANGES = { v6: "fd12::/16", v4: "10.0.0.0/8" } as const;

/** The resolvers the platform gives an ISOLATED sandbox (vm-init's DEFAULT_NAMESERVERS). */
export const ISOLATED_RESOLVERS = ["8.8.8.8", "1.1.1.1"] as const;

export const GUARD_TABLE = "rlocal_guard";

// ---- copies of a machine: nothing runs before the guard ---------------------------------
//
// The guard lives in the kernel, not on the disk. A fork or a template is a copy of the DISK, booted fresh: the Docker
// engine there starts again every container that has a restart policy, before anyone can install the guard. So a
// machine is never copied while its disk says "restart these": whoever asks for the copy (src/sandbox.ts) first HOLDS
// the containers (records each one's restart policy in a file on the disk, sets every policy to `no`, flushes), has
// the copy taken, then RELEASES them (puts the policies back, starts any that died meanwhile). The copy boots with
// nothing running and the file still there. Its first exec puts the policies back too, which starts nothing, and the
// `rlocal up` that follows installs the guard before it starts the first container (src/cli.ts, `apply`).
//
// The fragments are shell because they run through one exec from outside the machine. `docker` is the only
// program they use; test/sandbox.test.ts runs them against a stand-in.

/** On the disk, so a copy of it carries the record: `<id> <policy> <max retries> <was running>` per container. `.n` beside it counts the copies in flight. */
export const HELD_FILE = "/work/.rlocal-held";
/** Every fragment starts with this: where the record is (RLOCAL_HELD moves it, for the tests). */
const WHERE = `H="\${RLOCAL_HELD:-${HELD_FILE}}"`;

// Only containers that have a policy are touched: one that restarts never (a one-shot, an auto-removed run) has nothing to hold, and Docker refuses to update some of those.
const RECORD_AND_STOP_RESTARTS = `ids=$(docker ps -aq); if [ -n "$ids" ] && [ ! -s "$H" ]; then docker inspect --format '{{.Id}} {{.HostConfig.RestartPolicy.Name}} {{.HostConfig.RestartPolicy.MaximumRetryCount}} {{.State.Running}}' $ids > "$H.tmp" && mv "$H.tmp" "$H" && date +%s > "$H.at" && held=$(awk '$2 != "" && $2 != "no" { print $1 }' "$H") && if [ -n "$held" ]; then docker update --restart=no $held >/dev/null || exit 1; fi; fi`;
const RESTORE_RESTARTS = (start: boolean): string =>
  [
    `if [ -s "$H" ]; then while read -r id policy max running; do`,
    `case "$policy" in ""|no) ;; on-failure) if [ "\${max:-0}" -gt 0 ]; then docker update --restart="on-failure:$max" "$id" >/dev/null; else docker update --restart=on-failure "$id" >/dev/null; fi ;; *) docker update --restart="$policy" "$id" >/dev/null ;; esac`,
    // Only what the policy itself would have done while it was off: a container that DIED (no stop or kill was asked
    // of it since the hold; and, for on-failure, it exited non-zero) is started. One that somebody stopped stays stopped.
    ...(start
      ? [
          `if [ "$running" = true ] && [ -s "$H.at" ] && [ "$(docker inspect --format '{{.State.Running}}' "$id" 2>/dev/null)" = false ]; then`,
          `asked=$(docker events --since "$(cat "$H.at")" --until "$(date +%s)" --filter "container=$id" --filter event=kill --filter event=stop --format '{{.Action}}' 2>/dev/null | head -n 1)`,
          `code=$(docker inspect --format '{{.State.ExitCode}}' "$id" 2>/dev/null)`,
          `if [ -z "$asked" ] && { [ "$policy" != on-failure ] || [ "$code" != 0 ]; }; then docker start "$id" >/dev/null; fi`,
          `fi`,
        ]
      : []),
    `done < "$H"; fi; rm -f "$H" "$H.n" "$H.at"`,
  ].join("\n");
// What must be on the disk before it is copied: the record, and Docker's own note of each container's policy. Only
// those are flushed (a whole-disk sync waits for everything else the machine is writing); if that cannot be done, everything is.
const FLUSH = `sync "$H" "$H.n" /var/lib/docker/containers/*/hostconfig.json /var/lib/docker/containers/*/ 2>/dev/null || sync`;
/** One hold or release at a time in a machine (two copies can be asked for at once). */
const locked = (script: string): string => `${WHERE}\n(if command -v flock >/dev/null 2>&1; then flock 9; fi\n${script}\n) 9>"$H.lock"`;

/**
 * Shell, run in a machine BEFORE a copy of it is asked for: record every container's restart policy, set all to
 * `no`, count this copy, flush to the disk. Exits non-zero if it could not: the copy must then not be taken.
 */
export const HOLD_SHELL = locked(`${RECORD_AND_STOP_RESTARTS} || exit 1\nn=$(cat "$H.n" 2>/dev/null || echo 0); echo $((n + 1)) > "$H.n"\n${FLUSH}`);

/**
 * Shell, run in the machine that was copied once the copy has been taken: when no other copy is still in flight, put
 * every recorded policy back, start again the containers that were running when held and DIED meanwhile (what the
 * policy would have done), and remove the record. A container that was stopped on purpose while held is left stopped:
 * release restores what the hold changed, nothing else.
 */
export const RELEASE_SHELL = locked(`n=$(( $(cat "$H.n" 2>/dev/null || echo 1) - 1 ))\nif [ "$n" -gt 0 ]; then echo "$n" > "$H.n"; else\n${RESTORE_RESTARTS(true)}\nfi`);

/**
 * Shell for the first exec in a booted COPY, before anything else is done there. Prints one line,
 * `guard=<on|off> running=<n> stopped=<n> router=<n>`: what the machine was doing when the exec reached it. `running`
 * counts workload containers; rlocal's own router is counted apart and left alone (a seal on the workspace path
 * stops everything but the router, which holds requests meanwhile, so a copy taken under a seal boots with it: it
 * serves what is behind it and calls nothing). A copy taken under a hold or a seal boots with no workload running.
 * If workload containers do run with no guard in the kernel (the copy was taken some other way), they are held and
 * stopped at once. Then the recorded policies are put back, which starts nothing: the `rlocal up` that follows
 * installs the guard before it starts the first container.
 */
export const COPY_BOOT_SHELL = [
  WHERE,
  `g=off; if nft list table inet ${GUARD_TABLE} >/dev/null 2>&1; then g=on; fi`,
  `own=$(docker ps -q --filter "label=com.docker.compose.service=${ROUTER_KEY}" 2>/dev/null | tr '\\n' ' ')`,
  `w=""; for i in $(docker ps -q 2>/dev/null); do case " $own" in *" $i "*) ;; *) w="$w $i" ;; esac; done`,
  `r=$(echo $w | wc -w | tr -d ' '); o=$(echo $own | wc -w | tr -d ' '); s=0`,
  `if [ "$g" = off ] && [ "$r" -gt 0 ]; then ${RECORD_AND_STOP_RESTARTS}; docker stop -t 0 $w >/dev/null 2>&1; s=$r; fi`,
  RESTORE_RESTARTS(false),
  `echo "guard=$g running=$r stopped=$s router=$o"`,
].join("\n");

export function hostResolvConf(): string | undefined {
  try {
    return readFileSync("/etc/resolv.conf", "utf8");
  } catch {
    return undefined;
  }
}

/** The machine's resolvers when it sits on a Railway private network (its resolv.conf searches `railway.internal`); undefined anywhere else. */
export function privateNetwork(resolvConf: string | undefined = hostResolvConf()): { nameservers: string[] } | undefined {
  const lines = (resolvConf ?? "").split("\n");
  if (!lines.some(line => /^\s*search\s/.test(line) && /(^|\s)railway\.internal(\s|$)/.test(line))) return undefined;
  return { nameservers: lines.flatMap(line => /^\s*nameserver\s+(\S+)/.exec(line)?.[1] ?? []) };
}

const isV6 = (address: string): boolean => address.includes(":");
const ADDRESS = /^[0-9a-fA-F:.]+$/;

/** One environment service the sandbox was explicitly attached to, with the addresses its private name had when asked. */
export interface Attached {
  name: string;
  addresses: string[];
}

/**
 * The nftables script of the guard. Pure, unit-tested. `nameservers` are the machine's own resolvers (only those
 * inside the private ranges need an exception); `attached` is what --attach-private-network named.
 */
export function guardRules(input: { nameservers: string[]; attached?: Attached[] }): string {
  const resolvers = input.nameservers.filter(address => ADDRESS.test(address) && (isV6(address) ? /^fd12:/i.test(address) : address.startsWith("10.")));
  const allowed = (input.attached ?? []).flatMap(entry => entry.addresses.filter(address => ADDRESS.test(address)).map(address => ({ name: entry.name.replace(/[^\w.-]/g, ""), address })));
  return [
    // Created if missing, then deleted: replacing the table is one atomic step whether or not it existed.
    `table inet ${GUARD_TABLE}`,
    `delete table inet ${GUARD_TABLE}`,
    `table inet ${GUARD_TABLE} {`,
    `  chain private {`,
    // What came in (a request through the public address) is answered.
    `    ct state established,related accept`,
    // The machine's resolver lives on the private network. DNS to it stays open, for the machine and for what uses the
    // machine's resolver (an image build's steps): a name is not a connection, and every address it gives is rejected below.
    ...resolvers.map(address => `    ${isV6(address) ? "ip6" : "ip"} daddr ${address} meta l4proto { tcp, udp } th dport 53 accept`),
    ...allowed.map(({ name, address }) => `    ${isV6(address) ? "ip6" : "ip"} daddr ${address} counter accept comment "attached: ${name}"`),
    // Neighbour discovery is how the machine stays on its link at all (never a path to a service); a firewall that drops it loses IPv6.
    `    icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-solicit, nd-router-advert } accept`,
    `    ip6 daddr ${PRIVATE_RANGES.v6} counter reject with icmpx admin-prohibited`,
    `    ip daddr ${PRIVATE_RANGES.v4} counter reject with icmpx admin-prohibited`,
    `  }`,
    `  chain output {`,
    `    type filter hook output priority filter; policy accept;`,
    `    oifname "lo" accept`,
    `    jump private`,
    `  }`,
    // Before Docker's own forward chain: nothing a container sends is accepted ahead of this.
    `  chain forward {`,
    `    type filter hook forward priority filter - 10; policy accept;`,
    `    jump private`,
    `  }`,
    `}`,
    "",
  ].join("\n");
}

export interface GuardState {
  /** on: the rules are in the kernel. open: a private network, and no guard (refused or switched off). none: not on a private network, nothing to guard. */
  state: "on" | "open" | "none";
  attached: string[];
  detail: string;
}

/** What the kernel holds right now. */
export function guardState(resolvConf: string | undefined = hostResolvConf()): GuardState {
  if (!privateNetwork(resolvConf)) return { state: "none", attached: [], detail: "not on a Railway private network" };
  const listed = spawnSync("nft", ["list", "table", "inet", GUARD_TABLE], { encoding: "utf8" });
  return guardRead({ status: listed.status ?? 1, stdout: listed.stdout ?? "" });
}

/** The addresses a private name has on the machine's own resolver. Empty when it does not resolve (or off a private network). */
export function resolvePrivate(name: string): string[] {
  if (!/^[\w.-]+$/.test(name)) return [];
  const found = spawnSync("getent", ["ahosts", name], { encoding: "utf8", timeout: 10_000 });
  if (found.status !== 0) return [];
  return [...new Set(found.stdout.split("\n").map(line => line.trim().split(/\s+/)[0] ?? "").filter(address => ADDRESS.test(address)))];
}

/** The environment services a slice attaches to, resolved now. A name that does not resolve is attached to nothing. */
export function resolveAttached(domains: Record<string, string>, resolvConf: string | undefined = hostResolvConf()): Attached[] {
  if (!privateNetwork(resolvConf)) return [];
  return Object.entries(domains).map(([name, domain]) => ({ name, addresses: resolvePrivate(domain) }));
}

/** One awaited child process: what the guard's install needs of the machine. Injected in tests. */
export type GuardRun = (program: string, args: string[]) => Promise<{ status: number; stdout: string; stderr: string }>;

const runAwaited: GuardRun = (program, args) =>
  new Promise(done => {
    execFile(program, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? ((error as unknown as { code: number }).code) : 1) : 0;
      done({ status: code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") || (error && code === 1 ? error.message : "") });
    });
  });

/** What the kernel holds, from what `nft list table` printed (status and text). Pure. */
export function guardRead(listed: { status: number; stdout: string }): GuardState {
  if (listed.status !== 0 || !listed.stdout.includes(`daddr ${PRIVATE_RANGES.v6}`) || !listed.stdout.includes(`daddr ${PRIVATE_RANGES.v4}`)) return { state: "open", attached: [], detail: "on the environment's private network with no guard" };
  const attached = [...new Set([...listed.stdout.matchAll(/comment "attached: ([^"]+)"/g)].map(match => match[1]!))];
  return { state: "on", attached, detail: attached.length ? `new connections to the private network are rejected, except to ${attached.join(", ")}` : "new connections to the private network are rejected" };
}

/**
 * Puts the guard in place (or replaces it) on a machine that sits on a Railway private network; does nothing anywhere
 * else. Throws when it cannot: starting containers on the environment's network unguarded is the one thing `up` must
 * not do quietly. RLOCAL_NETWORK_GUARD=off is the way to say "start anyway", and it is reported as `open`.
 *
 * Install, then read back from the kernel, exactly as before; resolved only when the rules were read back (`on`). The
 * two `nft` processes are AWAITED, not synchronous: the caller is the apply, in the daemon, on every generation, and
 * while a synchronous child runs the daemon answers nothing (measured on a one-CPU sandbox: about 250 ms an apply).
 * The caller awaits this before anything is built or started, so nothing starts before the guard is verified.
 */
export async function ensureGuard(attached: Attached[] = [], resolvConf: string | undefined = hostResolvConf(), env: NodeJS.ProcessEnv = process.env, run: GuardRun = runAwaited): Promise<GuardState> {
  const network = privateNetwork(resolvConf);
  if (!network) return { state: "none", attached: [], detail: "not on a Railway private network" };
  if (env.RLOCAL_NETWORK_GUARD?.trim() === "off") {
    await run("nft", ["delete", "table", "inet", GUARD_TABLE]);
    return { state: "open", attached: [], detail: "RLOCAL_NETWORK_GUARD=off: this machine and its containers can reach every service of the environment" };
  }
  // From a file: this nft reads its rules from a regular file only (a pipe on stdin is refused).
  const file = join(mkdtempSync(join(tmpdir(), "rlocal-guard-")), "guard.nft");
  writeFileSync(file, guardRules({ nameservers: network.nameservers, attached }), { mode: 0o600 });
  let applied: Awaited<ReturnType<GuardRun>>;
  try {
    applied = await run("nft", ["-f", file]);
  } finally {
    rmSync(dirname(file), { recursive: true, force: true });
  }
  const now = applied.status === 0 ? guardRead(await run("nft", ["list", "table", "inet", GUARD_TABLE])) : undefined;
  if (now?.state !== "on") {
    throw new Error(
      `This machine is on the environment's private network and the guard that keeps it off the environment's services could not be installed (${(applied.stderr || "nft did not apply the rules").trim().split("\n")[0]}). Nothing was started. To start anyway, with every service of the environment reachable from here, set RLOCAL_NETWORK_GUARD=off.`,
    );
  }
  return now;
}

/**
 * What the kernel's table holds NOW: read, nothing installed (decision guard-state-reads-the-table). The table is
 * the fact, and any process may have written it since this daemon last installed it (an `rlocal up` run by a client
 * in the sandbox installs the guard itself, with or without an attached host): /state's sentence is this reading.
 */
export async function readGuard(resolvConf: string | undefined = hostResolvConf(), run: GuardRun = runAwaited): Promise<GuardState> {
  if (!privateNetwork(resolvConf)) return { state: "none", attached: [], detail: "not on a Railway private network" };
  return guardRead(await run("nft", ["list", "table", "inet", GUARD_TABLE]));
}

/**
 * The gate for whatever starts a container that was found on the disk rather than made by an apply (the daemon's
 * restart supervisor): true only once the guard has been verified by THIS process, so in this boot and by this
 * daemon; until then, the reason. A disk copied from elsewhere holds containers created on its source, and one
 * started before this machine's guard is read back would run on the environment's network unguarded (decision
 * copy-always-preparing). A verification that fails is tried again at the next asking; one that held is not repeated.
 * Not on a private network there is nothing to guard, and RLOCAL_NETWORK_GUARD=off is the user's own word to start
 * anyway: both let a start through, as they do in an apply.
 */
export function guardGate(verify: () => Promise<GuardState>): () => Promise<true | string> {
  let verified = false;
  return async () => {
    if (verified) return true;
    try {
      await verify();
      verified = true;
      return true;
    } catch (error) {
      return `this machine's guard has not been verified in this boot, so nothing found on the disk is started (${(error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200)})`;
    }
  };
}

/** What a daemon's guard record says: whether this process has installed the guard and read it back, and when. */
export interface GuardSaid {
  verified: boolean;
  /** The guard's own state when verified (`on`, `none`: not on a private network, `open`: switched off by the user). */
  state?: GuardState["state"];
  /** The guard's own sentence when verified; the last error while it is not. */
  detail: string;
  at: number;
  /** Askings so far that ended as this one did: the failures in a row while not verified; with the one that held, once verified. */
  attempts: number;
  /** While not verified: when the daemon asks again by itself. */
  nextAt?: number;
}

/** A guard that could not be installed is asked again by the daemon itself: 10 s apart for the first minute, then once a minute. */
export function guardRetryDelay(sinceFirstFailureMs: number): number {
  return sinceFirstFailureMs < 60_000 ? 10_000 : 60_000;
}

/**
 * The daemon's guard, installed and read back AT ITS START, before anything is started or carried (decision
 * guard-at-start): `verify` runs as this is made. The gate for what was found on the disk only READS the answer (it
 * waits for the start's own asking to end, and installs nothing). An asking that fails is made again by this record
 * itself (`guardRetryDelay`) until one holds, and the first that holds calls `onVerified` (the daemon releases what
 * was held): a workspace does not stay held until somebody happens to apply. `again`, `took` and `failed` are the
 * same asking made by what installs the guard anyway (ready's step 2, an apply): one record, whoever asked.
 * /state says it (`said`): verified or not, the attempts, the last error, when it asks next.
 */
export function guardAtStart(
  verify: () => Promise<GuardState>,
  options: { now?: () => number; delay?: (sinceFirstFailureMs: number) => number; onVerified?: () => void } = {},
): { said(): GuardSaid | undefined; gate(): Promise<true | string>; again(other?: () => Promise<GuardState>): Promise<GuardState>; took(state: GuardState): GuardState; failed(error: unknown): never; close(): void } {
  const now = options.now ?? Date.now;
  const delay = options.delay ?? guardRetryDelay;
  let said: GuardSaid | undefined;
  let failures = 0;
  let firstFailedAt = 0;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  // What an asking found, whoever made it (this record's own, ready's step 2, an apply's `ensureGuard`): recorded, and passed on.
  const took = (state: GuardState): GuardState => {
    const was = said?.verified;
    said = { verified: true, state: state.state, detail: state.detail, at: now(), attempts: failures + 1 };
    failures = 0;
    clearTimeout(timer);
    timer = undefined;
    if (was === false) {
      try {
        options.onVerified?.();
      } catch {}
    }
    return state;
  };
  const failed = (error: unknown): never => {
    const at = now();
    if (failures === 0) firstFailedAt = at;
    failures += 1;
    clearTimeout(timer);
    timer = undefined;
    const wait = delay(at - firstFailedAt);
    said = { verified: false, detail: (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 300), at, attempts: failures, ...(closed ? {} : { nextAt: at + wait }) };
    if (!closed) {
      timer = setTimeout(() => {
        timer = undefined;
        if (!closed) void ask(verify).catch(() => undefined);
      }, wait);
      timer.unref();
    }
    throw error;
  };
  const ask = (asking: () => Promise<GuardState>): Promise<GuardState> => asking().then(took, failed);
  const first = ask(verify).then(
    () => undefined,
    () => undefined,
  );
  return {
    said: () => said,
    took,
    failed,
    gate: async () => {
      await first;
      return said?.verified ? true : `this machine's guard has not been verified in this boot, so nothing found on the disk is started (${(said?.detail ?? "not asked").slice(0, 200)})`;
    },
    again: async other => {
      await first;
      return await ask(other ?? verify);
    },
    close: () => {
      closed = true;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
