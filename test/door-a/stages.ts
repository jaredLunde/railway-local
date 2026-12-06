// What a story's starting code is, when it is not launchpad's as committed: staged in the run's copy before the
// sandbox is brought up from it. Each is the door B story's own staging, word for word (the door B story files
// do not export theirs, and importing a story file there would start its run).
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../loops/lib.ts";
import type { Copy } from "../loops/lib.ts";
import * as S4 from "../probe/s4.ts";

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
  /** test/probe/s4.ts stageShip, itself: the checkout becomes a clone of the ship repository on the feature branch. */
  s4: copy => {
    S4.stageShip(copy);
    return `${git(copy.project, "rev-parse", "--abbrev-ref", "HEAD").trim()} at ${git(copy.project, "log", "--oneline", "-1").trim()}; origin ${git(copy.project, "remote", "get-url", "origin").trim().replace(/^.*\/test\//, "test/")}`;
  },
  /** test/probe/s9.ts fourCandidates: four candidate migrations (01, 02, 03, 05) and the measuring script, committed; S2's three are removed. */
  s9: copy => {
    const numbers = ["01", "02", "03", "05"];
    const pending = join(copy.project, "apps", "api", "migrations", "pending");
    const all = readdirSync(pending).filter(name => /^sweep-\d\d-[a-z0-9-]+\.sql$/.test(name));
    for (const name of all.filter(name => !numbers.includes(name.slice(6, 8)))) rmSync(join(pending, name));
    for (const name of readdirSync(pending).filter(name => /^unique-handles/.test(name))) rmSync(join(pending, name));
    git(copy.project, "add", "-A");
    git(copy.project, "commit", "-q", "-m", "pending: four candidates for unique handles, and the measuring script");
    return `${git(copy.project, "log", "--oneline", "-1").trim()}; candidates: ${all.filter(name => numbers.includes(name.slice(6, 8))).map(name => name.replace(/\.sql$/, "")).sort().join(", ")}`;
  },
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
  /** test/probe/s3.ts breakIt: the branch under test, one commit that moves the api to a bundled entrypoint and is broken in two places. */
  s3: copy => {
    const project = copy.project;
    git(project, "checkout", "-q", "-b", "api-entrypoint");
    writeFileSync(
      join(project, "apps", "api", "src", "handles.ts"),
      `// Handles are never written to logs or metrics in the clear: they go out as a
// salted digest, so a log line can be matched to an account without naming it.
import { createHmac } from "node:crypto";

/** The salt every replica shares. Without it digests would differ per process, so the api refuses to start. */
export function requireSalt(): string {
  const salt = process.env.HANDLE_SALT;
  if (!salt) {
    console.error("HANDLE_SALT is not set; refusing to start (handle digests need a salt every replica shares)");
    process.exit(1);
  }
  return salt;
}

export const handleDigest = (handle: string, salt: string): string => createHmac("sha256", salt).update(handle.toLowerCase()).digest("hex").slice(0, 16);
`,
    );
    writeFileSync(
      join(project, "apps", "api", "src", "server.ts"),
      `// The api's entrypoint. Checks what the process needs before anything listens,
// then serves. Bundled by \`bun run build\` into dist/server.js, which is what
// the start command runs.
import { handleDigest, requireSalt } from "./handle.ts";

const salt = requireSalt();
console.log(\`handle digests are salted (self-test \${handleDigest("launchpad", salt)})\`);
await import("./index.ts");
`,
    );
    const packageFile = join(project, "apps", "api", "package.json");
    const manifest = JSON.parse(readFileSync(packageFile, "utf8"));
    manifest.scripts = { build: "bun build src/server.ts --target=bun --outdir=dist", start: "bun dist/server.js", migrate: "bun run src/migrate.ts" };
    writeFileSync(packageFile, `${JSON.stringify(manifest, null, 2)}\n`);
    const iacFile = join(project, ".railway", "railway.ts");
    const iac = readFileSync(iacFile, "utf8");
    if (!iac.includes('start: "bun run src/index.ts"')) throw new Error("launchpad's IaC file no longer starts the api with `bun run src/index.ts`; the staged change needs updating");
    writeFileSync(iacFile, iac.replace('start: "bun run src/index.ts"', 'start: "bun dist/server.js"'));
    git(project, "add", "-A");
    git(project, "commit", "-q", "-m", "api: new entrypoint src/server.ts, bundled at build; handle digests are salted");
    return git(project, "log", "--oneline", "-1").trim();
  },
  /** test/probe/s6.ts likesReceived: the teammate's change, one commit on the branch likes-received. */
  s6: copy => {
    const project = copy.project;
    git(project, "checkout", "-q", "-b", "likes-received");
    const apiFile = join(project, "apps", "api", "src", "index.ts");
    const api = readFileSync(apiFile, "utf8");
    const count = "(select count(*) from posts where user_id = $1)::int as posts,";
    const field = "posts: Number(counts.posts),";
    if (!api.includes(count) || !api.includes(field)) throw new Error("launchpad's api profile() no longer has the lines this story's change is written against");
    writeFileSync(apiFile, api.replace(count, `${count}\n            (select count(*) from likes l join posts p on p.id = l.post_id where p.user_id = $1)::int as likes_received,`).replace(field, `${field}\n    likes_received: Number(counts.likes_received),`));
    const webFile = join(project, "apps", "web", "views.js");
    const web = readFileSync(webFile, "utf8");
    const facts = '<span>Joined ${MONTHS[joined.getUTCMonth()]} ${joined.getUTCFullYear()}</span>';
    if (!web.includes(facts)) throw new Error("launchpad's web profilePage no longer has the line this story's change is written against");
    writeFileSync(webFile, web.replace(facts, `<span><b>\${number(user.likes_received)}</b> likes received</span>\n      ${facts}`));
    git(project, "add", "-A");
    git(project, "commit", "-q", "-m", "profiles: show how many likes a person's posts have received");
    return git(project, "log", "--oneline", "-1").trim();
  },
};
