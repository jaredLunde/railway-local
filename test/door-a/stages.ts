// What a story's starting code is, when it is not launchpad's as committed: staged in the run's copy before the
// sandbox is brought up from it. Each is the door B story's own staging, word for word (the door B story files
// do not export theirs, and importing a story file there would start its run).
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../loops/lib.ts";
import type { Copy } from "../loops/lib.ts";

const API = join("apps", "api", "src", "index.ts");
// test/probe/s5.ts CANONICAL and BUGGED.
const S5_CANONICAL = `/** Exact handle first; a different case finds the oldest account with that name. */
async function findUser(handle: string): Promise<any | null> {
  const exact = await q(\`select * from users where handle = $1\`, [handle]);
  if (exact.length) return exact[0];
  const loose = await q(\`select * from users where lower(handle) = lower($1) order by created_at, id limit 1\`, [handle]);
  return loose[0] ?? null;
}`;
const S5_BUGGED = `/** Handles are matched in any case: /u/Quiet_Fern and a sign-in as QUIET_FERN both find @quiet_fern. */
async function findUser(handle: string): Promise<any | null> {
  const found = await q(\`select * from users where lower(handle) = lower($1)\`, [handle]);
  // A handle belongs to one account. Fail loudly rather than show somebody the wrong one.
  if (found.length > 1) throw new Error(\`handle lookup matched \${found.length} accounts\`);
  return found[0] ?? null;
}`;

export const STAGES: Record<string, (copy: Copy) => string> = {
  /** test/probe/s5.ts stageBug: one commit on top of the app, with the data-dependent bug. */
  s5: copy => {
    const file = join(copy.project, API);
    const source = readFileSync(file, "utf8");
    if (!source.includes(S5_CANONICAL)) throw new Error("launchpad's api no longer has the findUser this story rewrites; the staged bug needs updating");
    writeFileSync(file, source.replace(S5_CANONICAL, S5_BUGGED));
    rmSync(join(copy.project, "apps", "api", "migrations", "pending"), { recursive: true, force: true });
    git(copy.project, "add", "-A");
    git(copy.project, "commit", "-q", "-m", "api: handles match in any case (profile links, mentions, sign-in)");
    return git(copy.project, "log", "--oneline", "-1").trim();
  },
};
