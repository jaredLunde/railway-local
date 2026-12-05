import { appendFileSync } from "node:fs";

// Timestamps for the speed benchmark (test/bench/speed.ts). Instrumentation only:
// with RLOCAL_TIMING_FILE unset (always, outside the benchmark) `mark` does nothing.
// With it set, each call appends one JSON line `{ ts, pid, phase, ... }` (ts in ms
// since the epoch, on the clock of the machine that wrote it) to that file. Names and
// numbers only: never a value of a variable, a token or a command line.

/** The file marks go to in this process, if any. */
export const timingFile = (): string | undefined => process.env.RLOCAL_TIMING_FILE || undefined;

export function mark(phase: string, detail: Record<string, string | number | boolean | undefined> = {}): void {
  const file = timingFile();
  if (!file) return;
  try {
    appendFileSync(file, `${JSON.stringify({ ts: Date.now(), pid: process.pid, phase, ...detail })}\n`);
  } catch {
    // A benchmark's log must never change what the command does.
  }
}

/** Where the rlocal inside a sandbox writes its marks when this one is asked for them: beside its state, which a sync never replaces. */
export const REMOTE_TIMING_FILE = "/work/.rlocal-timing.jsonl";

/**
 * A shell fragment (ending in `&&`) that appends one mark from inside a sandbox (the sandbox's clock), or nothing when marks are off.
 * `date +%s%3N` is GNU date, which the sandbox image has.
 */
export function shellMark(phase: string): string {
  return timingFile() ? `echo "{\\"ts\\":$(date +%s%3N),\\"phase\\":\\"${phase}\\"}" >> ${REMOTE_TIMING_FILE} && ` : "";
}

/** The environment assignment that turns marks on for the rlocal run inside a sandbox, or nothing when they are off here. */
export const remoteTimingEnv = (): string => (timingFile() ? `RLOCAL_TIMING_FILE=${REMOTE_TIMING_FILE} ` : "");
