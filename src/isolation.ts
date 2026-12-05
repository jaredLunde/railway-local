import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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
  if (listed.status !== 0 || !listed.stdout.includes(`daddr ${PRIVATE_RANGES.v6}`) || !listed.stdout.includes(`daddr ${PRIVATE_RANGES.v4}`)) return { state: "open", attached: [], detail: "on the environment's private network with no guard" };
  const attached = [...new Set([...listed.stdout.matchAll(/comment "attached: ([^"]+)"/g)].map(match => match[1]!))];
  return { state: "on", attached, detail: attached.length ? `new connections to the private network are rejected, except to ${attached.join(", ")}` : "new connections to the private network are rejected" };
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

/**
 * Puts the guard in place (or replaces it) on a machine that sits on a Railway private network; does nothing anywhere
 * else. Throws when it cannot: starting containers on the environment's network unguarded is the one thing `up` must
 * not do quietly. RLOCAL_NETWORK_GUARD=off is the way to say "start anyway", and it is reported as `open`.
 */
export function ensureGuard(attached: Attached[] = [], resolvConf: string | undefined = hostResolvConf(), env: NodeJS.ProcessEnv = process.env): GuardState {
  const network = privateNetwork(resolvConf);
  if (!network) return { state: "none", attached: [], detail: "not on a Railway private network" };
  if (env.RLOCAL_NETWORK_GUARD?.trim() === "off") {
    spawnSync("nft", ["delete", "table", "inet", GUARD_TABLE], { encoding: "utf8" });
    return { state: "open", attached: [], detail: "RLOCAL_NETWORK_GUARD=off: this machine and its containers can reach every service of the environment" };
  }
  // From a file: this nft reads its rules from a regular file only (a pipe on stdin is refused).
  const file = join(mkdtempSync(join(tmpdir(), "rlocal-guard-")), "guard.nft");
  writeFileSync(file, guardRules({ nameservers: network.nameservers, attached }), { mode: 0o600 });
  const applied = spawnSync("nft", ["-f", file], { encoding: "utf8" });
  rmSync(dirname(file), { recursive: true, force: true });
  const now = applied.status === 0 ? guardState(resolvConf) : undefined;
  if (now?.state !== "on") {
    throw new Error(
      `This machine is on the environment's private network and the guard that keeps it off the environment's services could not be installed (${(applied.stderr || applied.error?.message || "nft did not apply the rules").trim().split("\n")[0]}). Nothing was started. To start anyway, with every service of the environment reachable from here, set RLOCAL_NETWORK_GUARD=off.`,
    );
  }
  return now;
}
