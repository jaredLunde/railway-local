// `rlocal settle`, as a login shell's guard calls it on a sandbox's disk (docs/decisions.md "copy-settle-2"): the
// same one step the daemon runs at its start and first in the ready procedure (src/hosts.ts `settleCopy`), for the
// case where a host is launched on a copy before any daemon has started there. Needs no daemon and loads nothing of
// the project. When the disk's mark names this sandbox it is one small read; a shell can skip even the process:
//
//   the line `settleShellLine(<project>)` below returns
//
// The sandbox's id is RAILWAY_SANDBOX_ID where the shell has it; where it has not (what a launcher's login shell has
// is not known until it is read on a real sandbox), it is read from the sandbox's own record on the disk
// (`/work/.rlocal/seed.json`, `sandbox`), which the client rewrites on every copy. Before that rewrite the record
// still names the source: the mark then matches, nothing is settled by this call, and the daemon's own settle, which
// has the id from its environment, does it.
//
// Prints one line saying what it cleared; exits 0 whatever it found (a login must not fail on it), 1 only when no
// sandbox to settle for could be had from either place.

import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { seedRecord, settleCopy } from "./hosts.ts";
import type { Host } from "./hosts.ts";

const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * The one line a login file runs (sh, bash and zsh alike). When the disk's mark names this sandbox it is one `cat`
 * and a comparison, no process of ours; otherwise it runs this file, if it and node are there, and whatever
 * happens it prints nothing and leaves the shell's status 0: a login never fails or speaks because of it.
 * `source` is where this file is in a sandbox.
 */
export function settleShellLine(projectDir: string, source = "/opt/rlocal/src/settle.ts"): string {
  const mark = `${projectDir.replace(/\/+$/, "")}/.railway/local/workspace/settled-for`;
  return `[ "$(cat ${quote(mark)} 2>/dev/null)" = "\${RAILWAY_SANDBOX_ID:-unknown}" ] || { [ -f ${quote(source)} ] && command -v node >/dev/null 2>&1 && node --experimental-strip-types --disable-warning=ExperimentalWarning ${quote(source)} ${quote(projectDir)} >/dev/null 2>&1; } || true`;
}

export function settleCommand(projectDir: string, sandboxId: string | undefined, options: { home?: string; hosts?: Host[]; seedFile?: string } = {}): { status: number; line: string } {
  const { seedFile: _, ...carried } = options;
  const stateDir = join(resolve(projectDir), ".railway", "local", "workspace");
  sandboxId ||= seedRecord(stateDir, options.seedFile).sandbox;
  if (!sandboxId) return { status: 1, line: "rlocal settle: not in a sandbox (RAILWAY_SANDBOX_ID is not set and the disk has no record of its sandbox); nothing to settle" };
  try {
    const settled = settleCopy(stateDir, sandboxId, carried);
    if (!settled.copy) return { status: 0, line: "" };
    return { status: 0, line: `rlocal settle: this disk came from sandbox ${settled.from?.slice(0, 8)}; cleared: ${settled.cleared.join("; ") || "nothing"}` };
  } catch (error) {
    return { status: 0, line: `rlocal settle: could not settle this disk (${error instanceof Error ? error.message : String(error)})` };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const done = settleCommand(process.argv[2] ?? process.cwd(), process.env.RAILWAY_SANDBOX_ID);
  if (done.line) process.stderr.write(`${done.line}\n`);
  process.exit(done.status);
}
