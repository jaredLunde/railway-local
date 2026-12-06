// `rlocal settle`, as a login shell's guard calls it on a sandbox's disk (docs/decisions.md "copy-settle-2"): the
// same one step the daemon runs at its start and first in the ready procedure (src/hosts.ts `settleCopy`), for the
// case where a host is launched on a copy before any daemon has started there. Needs no daemon and loads nothing of
// the project. When the disk's mark names this sandbox it is one small read; a shell can skip even the process:
//
//   [ "$(cat <project>/.railway/local/workspace/settled-for 2>/dev/null)" = "$RAILWAY_SANDBOX_ID" ] || node <this file> <project>
//
// Prints one line saying what it cleared; exits 0 whatever it found (a login must not fail on it), 1 only when it
// was not given a sandbox to settle for.

import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { settleCopy } from "./hosts.ts";

export function settleCommand(projectDir: string, sandboxId: string | undefined): { status: number; line: string } {
  if (!sandboxId) return { status: 1, line: "rlocal settle: not in a sandbox (RAILWAY_SANDBOX_ID is not set); nothing to settle" };
  try {
    const settled = settleCopy(join(resolve(projectDir), ".railway", "local", "workspace"), sandboxId);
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
