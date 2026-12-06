// This machine's paging counters, for the pace rule (docs/decisions.md "host-pace"): a timed step is like for like
// with another only if this machine (the raildev host: every sandbox's memory is its memory) was not paging heavily
// over it. macOS only (`vm_stat`, `sysctl vm.swapusage`); elsewhere every figure is undefined and `read` says so.
//
// As a module:
//   const before = hostSwap();  … the timed step …  const over = swapDelta(before, hostSwap());
// As a command (one JSON line each):
//   node --experimental-strip-types test/harness/host-swap.ts                  the counters now
//   node --experimental-strip-types test/harness/host-swap.ts --since '<line>' the change since an earlier line
import { spawnSync } from "node:child_process";
import { loadavg } from "node:os";

export interface HostSwap {
  /** ms since the epoch. */
  at: number;
  /** False where the counters cannot be read (not macOS, or the command failed): the other figures are absent. */
  read: boolean;
  /** Counts since boot, in pages. */
  swapins?: number;
  swapouts?: number;
  pageins?: number;
  pageouts?: number;
  compressions?: number;
  decompressions?: number;
  /** Pages held in the compressor now, and swap in use now (MB). */
  compressorPages?: number;
  swapUsedMb?: number;
  /** One-minute load average. */
  load: number;
}

/** `vm_stat`'s and `sysctl vm.swapusage`'s text, taken apart. Pure. */
export function parseHostSwap(vmStat: string, swapUsage: string, at: number, load: number): HostSwap {
  const count = (name: string): number | undefined => {
    const found = new RegExp(`^${name}:\\s+(\\d+)\\.?\\s*$`, "m").exec(vmStat);
    return found ? Number(found[1]) : undefined;
  };
  const swapins = count("Swapins");
  const swapouts = count("Swapouts");
  if (swapins === undefined || swapouts === undefined) return { at, read: false, load };
  const used = /used = ([\d.]+)M/.exec(swapUsage);
  return {
    at,
    read: true,
    swapins,
    swapouts,
    pageins: count("Pageins"),
    pageouts: count("Pageouts"),
    compressions: count("Compressions"),
    decompressions: count("Decompressions"),
    compressorPages: count("Pages stored in compressor"),
    ...(used ? { swapUsedMb: Math.round(Number(used[1])) } : {}),
    load,
  };
}

/** The counters now. Never throws. */
export function hostSwap(): HostSwap {
  const at = Date.now();
  const load = Math.round((loadavg()[0] ?? 0) * 100) / 100;
  if (process.platform !== "darwin") return { at, read: false, load };
  const run = (command: string, args: string[]): string => {
    const ran = spawnSync(command, args, { encoding: "utf8", timeout: 5000 });
    return ran.status === 0 ? ran.stdout : "";
  };
  return parseHostSwap(run("vm_stat", []), run("sysctl", ["vm.swapusage"]), at, load);
}

export interface SwapDelta {
  read: boolean;
  seconds: number;
  /** Pages over the step, and per second. */
  swapins?: number;
  swapouts?: number;
  swapinsPerSecond?: number;
  swapoutsPerSecond?: number;
  compressions?: number;
  decompressions?: number;
  /** Swap in use at the end (MB) and the load at each end. */
  swapUsedMb?: number;
  load: [number, number];
}

/** What changed between two readings. Pure. */
export function swapDelta(before: HostSwap, after: HostSwap): SwapDelta {
  const seconds = Math.max(0.001, (after.at - before.at) / 1000);
  const load: [number, number] = [before.load, after.load];
  if (!before.read || !after.read) return { read: false, seconds: Math.round(seconds * 10) / 10, load };
  const over = (name: "swapins" | "swapouts" | "compressions" | "decompressions"): number => (after[name] ?? 0) - (before[name] ?? 0);
  return {
    read: true,
    seconds: Math.round(seconds * 10) / 10,
    swapins: over("swapins"),
    swapouts: over("swapouts"),
    swapinsPerSecond: Math.round(over("swapins") / seconds),
    swapoutsPerSecond: Math.round(over("swapouts") / seconds),
    compressions: over("compressions"),
    decompressions: over("decompressions"),
    ...(after.swapUsedMb !== undefined ? { swapUsedMb: after.swapUsedMb } : {}),
    load,
  };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop() ?? "\0")) {
  const since = process.argv.indexOf("--since");
  const now = hostSwap();
  if (since > 0 && process.argv[since + 1]) console.log(JSON.stringify(swapDelta(JSON.parse(process.argv[since + 1]!) as HostSwap, now)));
  else console.log(JSON.stringify(now));
}
