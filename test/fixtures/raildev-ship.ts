// The environment a merge ships to, and the git history that is merged.
//
// A SECOND production-like copy of the real Launchpad app on raildev, made with
// the functions of test/fixtures/raildev-launchpad-app.ts (same IaC, same seed,
// same four case-variant handles), so the story's fixture is never touched:
// shipping changes this one.
//
//   node --experimental-strip-types test/fixtures/raildev-ship.ts repo      (re)build the scratch git repository
//   node --experimental-strip-types test/fixtures/raildev-ship.ts create    project, deploy main, seed, record
//   node --experimental-strip-types test/fixtures/raildev-ship.ts status
//   node --experimental-strip-types test/fixtures/raildev-ship.ts destroy --yes
//
// The scratch repository lives under test/.tmp/ship (outside this repo's index):
//   launchpad.git   the "remote" (bare)
//   launchpad       a working clone; `main` is what production runs
// Branches: `feature/unique-handles` (IaC + code + migration), `broken/bad-migration`
// (a migration that cannot pass on production's rows). Commits carry fixed dates,
// so rebuilding gives the same hashes.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup } from "../../src/raildev.ts";
import * as app from "./raildev-launchpad-app.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
export const SHIP_TMP = join(REPO, "test", ".tmp", "ship");
export const REMOTE = join(SHIP_TMP, "launchpad.git");
export const CLONE = join(SHIP_TMP, "launchpad");
/** A plain export of the commit production was first deployed from. */
const BASE = join(SHIP_TMP, "base");
export const FACTS = join(HERE, "raildev-ship.json");
export const STAGE = join(SHIP_TMP, "stage", "launchpad");
export const FEATURE_BRANCH = "feature/unique-handles";
export const BROKEN_BRANCH = "broken/bad-migration";
export const FLAG = "HANDLE_RENAMES";

export function useShipFixture(appDir = BASE): void {
  app.configure({ app: appDir, stage: STAGE, facts: FACTS, projectPrefix: "launchpad-app-ship" });
}

// ---------------------------------------------------------------- git

export function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...env } });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${(run.stderr || run.stdout).trim()}`);
  return run.stdout.trim();
}

let clock = Date.parse("2026-12-04T18:00:00Z");
function commit(message: string, author = "Mara Lindqvist <mara@launchpad.example>"): string {
  clock += 37 * 60_000;
  const date = new Date(clock).toISOString();
  const [, name, email] = author.match(/^(.*) <(.*)>$/)!;
  git(CLONE, ["add", "-A"]);
  git(CLONE, ["commit", "-q", "-m", message], { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  return git(CLONE, ["rev-parse", "HEAD"]);
}

function edit(file: string, from: string, to: string): void {
  const path = join(CLONE, file);
  const text = readFileSync(path, "utf8");
  if (text.split(from).length - 1 !== 1) throw new Error(`${file}: expected exactly one "${from.slice(0, 60)}…", found ${text.split(from).length - 1}. launchpad/ changed; update test/fixtures/raildev-ship.ts.`);
  writeFileSync(path, text.replace(from, () => to));
}

const write = (file: string, text: string) => {
  mkdirSync(dirname(join(CLONE, file)), { recursive: true });
  writeFileSync(join(CLONE, file), text);
};

// ---------------------------------------------------------------- the change that ships

/** The kept fix of the verify story (migrations/pending/unique-handles-fix-rename.sql), as the next numbered migration. */
const MIGRATION = `-- Handles are unique regardless of case.
--
-- Two accounts whose handles differ only by case are two people. The older
-- account keeps the handle. The newer one gets a free handle (its own,
-- lower-cased, with a numeric suffix) and the rename is recorded, so the app can
-- tell that person and say so on their profile. Nothing else about either account changes.
--
-- Chosen in a sandbox on a fork of production's data: the plain unique index
-- fails there on four pairs, deleting the newer accounts loses their posts, and
-- lower-casing in place fails on the existing unique constraint. This file is
-- pending/unique-handles-fix-rename.sql; the runner (src/migrate.ts) wraps a
-- numbered migration in one transaction, so its own begin/commit are gone and
-- the index is built in that transaction rather than concurrently (5,000 rows).

create table handle_renames (
  user_id bigint primary key references users (id),
  old_handle text not null,
  new_handle text not null,
  renamed_at timestamptz not null default now()
);

insert into handle_renames (user_id, old_handle, new_handle)
  select ranked.id, ranked.handle,
         (select lower(ranked.handle) || '_' || n
            from generate_series(2, 1000) n
           where not exists (select 1 from users taken where lower(taken.handle) = lower(ranked.handle) || '_' || n)
           offset ranked.place - 2 limit 1)
  from (select id, handle, row_number() over (partition by lower(handle) order by created_at, id) as place from users) ranked
  where ranked.place >= 2;

update users set handle = renames.new_handle from handle_renames renames where users.id = renames.user_id;

create unique index users_handle_lower_key on users (lower(handle));
`;

/** Recomputes nothing: counts handles held twice ignoring case, every ten minutes, and says so in its log. */
const AUDIT_FUNCTION = `// Watches the invariant the unique-handles migration established: no two
// accounts hold the same handle ignoring case. Runs every ten minutes; a
// non-zero count exits 1, so the run shows as failed.
import { SQL } from "bun";

const sql = new SQL(process.env.DATABASE_URL!, { max: 1 });
const [row] = await sql\`
  select (select count(*) from (select 1 from users group by lower(handle) having count(*) > 1) held)::int as held_twice,
         (select count(*) from users)::int as users\`;
console.log(JSON.stringify({ at: new Date().toISOString(), users: row.users, handles_held_twice: row.held_twice }));
await sql.close();
process.exit(row.held_twice === 0 ? 0 : 1);
`;

function featureIac(): void {
  edit(
    ".railway/railway.ts",
    `  const api = service("api", {`,
    `  // Checks every ten minutes that no handle is held twice ignoring case.
  const handleAudit = fn("handle-audit", {
    codeFile: "./functions/handle-audit.ts",
    deploy: { cronSchedule: "*/10 * * * *", restartPolicyType: "NEVER" },
    env: { DATABASE_URL: db.env.DATABASE_URL },
  });

  const api = service("api", {`,
  );
  edit(
    ".railway/railway.ts",
    `      DEMO_PASSWORD: preserve(),\n`,
    `      DEMO_PASSWORD: preserve(),
      // Feature flag: profiles of renamed accounts say what they were called,
      // and the old spelling of a handle leads to the account that held it.
      ${FLAG}: "on",\n`,
  );
  edit(".railway/railway.ts", `resources: [web, api, worker, unfurl, trending, db,`, `resources: [web, api, worker, unfurl, trending, handleAudit, db,`);
  write(".railway/functions/handle-audit.ts", AUDIT_FUNCTION);
}

function featureApi(): void {
  const file = "apps/api/src/index.ts";
  edit(file, `const WARM = 400;`, `// Feature flag (set in .railway/railway.ts): renamed accounts are found by their old handle and say so.\nconst HANDLE_RENAMES = env.${FLAG} === "on";\nconst WARM = 400;`);
  edit(
    file,
    `async function findUser(handle: string): Promise<any | null> {\n`,
    `async function findUser(handle: string): Promise<any | null> {
  if (HANDLE_RENAMES) {
    // The exact old spelling of a renamed handle still leads to the person who held it.
    const renamed = await q(\`select u.* from handle_renames r join users u on u.id = r.user_id where r.old_handle = $1\`, [handle]);
    if (renamed.length) return renamed[0];
  }
`,
  );
  edit(
    file,
    `  return {\n    ...userOut(user),\n    posts: Number(counts.posts),`,
    `  const renamed = HANDLE_RENAMES ? await q(\`select old_handle, renamed_at from handle_renames where user_id = $1\`, [user.id]) : [];
  return {
    ...userOut(user),
    ...(renamed.length ? { renamed_from: renamed[0].old_handle as string, renamed_at: renamed[0].renamed_at } : {}),
    posts: Number(counts.posts),`,
  );
  edit(file, `    uptime_s: Math.round((Date.now() - started) / 1000),\n`, `    uptime_s: Math.round((Date.now() - started) / 1000),\n    features: { handle_renames: HANDLE_RENAMES },\n`);
}

function featureWeb(): void {
  edit(
    "apps/web/views.js",
    `    \${user.bio ? \`<p class="profile-bio">\${richText(user.bio)}</p>\` : ""}\n    <p class="profile-facts">`,
    `    \${user.renamed_from ? \`<p class="profile-renamed" data-renamed-from="\${esc(user.renamed_from)}">Formerly <b>@\${esc(user.renamed_from)}</b>. Handles are now unique regardless of capitals, and an older account holds this one in lower case.</p>\` : ""}
    \${user.bio ? \`<p class="profile-bio">\${richText(user.bio)}</p>\` : ""}
    <p class="profile-facts">`,
  );
  const css = join(CLONE, "apps/web/static/app.css");
  writeFileSync(css, `${readFileSync(css, "utf8").trimEnd()}\n\n/* A renamed account says what it used to be called. */\n.profile-renamed {\n  margin: 10px 0 0;\n  padding: 10px 14px;\n  border-left: 3px solid #c2410c;\n  background: rgba(194, 65, 12, 0.08);\n  border-radius: 6px;\n  font-size: 0.95rem;\n}\n`);
}

// ---------------------------------------------------------------- repo

export interface RepoFacts {
  remote: string;
  clone: string;
  base: string;
  feature: { branch: string; commits: string[]; head: string };
  broken: { branch: string; head: string };
}

/** Builds the scratch repository from launchpad/ as it is now. Deletes what was there. */
export function buildRepo(): RepoFacts {
  rmSync(REMOTE, { recursive: true, force: true });
  rmSync(CLONE, { recursive: true, force: true });
  rmSync(BASE, { recursive: true, force: true });
  mkdirSync(SHIP_TMP, { recursive: true });
  git(SHIP_TMP, ["init", "-q", "--bare", "-b", "main", REMOTE]);
  const source = join(REPO, "launchpad");
  cpSync(source, CLONE, { recursive: true, filter: path => !/(^|\/)(node_modules|__pycache__|\.railway\/local(\.env)?)(\/|$)/.test(path.slice(source.length)) });
  writeFileSync(join(CLONE, ".gitignore"), "node_modules\n.railway/local\n.railway/local.env\n__pycache__\n");
  git(CLONE, ["init", "-q", "-b", "main"]);
  git(CLONE, ["remote", "add", "origin", REMOTE]);
  const base = commit("Launchpad: web, api, worker, db, cache, functions");
  git(CLONE, ["push", "-q", "-u", "origin", "main"]);
  mkdirSync(BASE, { recursive: true });
  spawnSync("sh", ["-c", `git archive ${base} | tar -x -C ${JSON.stringify(BASE)}`], { cwd: CLONE });

  git(CLONE, ["checkout", "-q", "-b", FEATURE_BRANCH]);
  write("apps/api/migrations/003_unique_handles.sql", MIGRATION);
  rmSync(join(CLONE, "apps/api/migrations/pending/unique-handles-fix-rename.sql"));
  const first = commit("Make handles unique regardless of case (keep both accounts, rename the newer)", "Idris Okafor <idris@launchpad.example>");
  featureApi();
  featureWeb();
  const second = commit("Say on a renamed account's profile what it was called; old spelling still finds it", "Idris Okafor <idris@launchpad.example>");
  featureIac();
  const third = commit("Turn handle renames on in the api; audit the invariant every ten minutes", "Idris Okafor <idris@launchpad.example>");
  git(CLONE, ["push", "-q", "origin", FEATURE_BRANCH]);

  // A change nobody verified on production's data: the plain unique index, which the four pairs make impossible.
  git(CLONE, ["checkout", "-q", "main"]);
  git(CLONE, ["checkout", "-q", "-b", BROKEN_BRANCH]);
  write("apps/api/migrations/003_unique_handles.sql", `-- Handles are unique regardless of case.\ncreate unique index users_handle_lower_key on users (lower(handle));\n`);
  edit(".railway/railway.ts", `      DEMO_PASSWORD: preserve(),\n`, `      DEMO_PASSWORD: preserve(),\n      ${FLAG}: "on",\n`);
  const broken = commit("Unique index on lower(handle)", "Idris Okafor <idris@launchpad.example>");
  git(CLONE, ["push", "-q", "origin", BROKEN_BRANCH]);
  git(CLONE, ["checkout", "-q", "main"]);
  return { remote: REMOTE, clone: CLONE, base, feature: { branch: FEATURE_BRANCH, commits: [first, second, third], head: third }, broken: { branch: BROKEN_BRANCH, head: broken } };
}

// ---------------------------------------------------------------- commands

async function destroy(confirmed: boolean): Promise<unknown> {
  useShipFixture();
  const facts = app.readFacts();
  if (!facts) throw new Error(`No ship environment recorded (${FACTS}).`);
  if (!facts.projectName.startsWith("launchpad-app-ship-")) throw new Error(`${FACTS} names ${facts.projectName}, which is not a ship environment; refusing.`);
  if (!confirmed) throw new Error(`This deletes project ${facts.projectName} (${facts.projectId}) and its volumes: run destroy --yes to go ahead.`);
  const result = await cleanup(facts.ledger);
  renameSync(FACTS, `${FACTS}.destroyed`);
  return { destroyed: facts.projectId, ...result, ledger: facts.ledger };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...flags] = process.argv.slice(2);
  try {
    let result: unknown;
    if (command === "repo") result = buildRepo();
    else if (command === "create") {
      if (!existsSync(BASE)) buildRepo();
      useShipFixture();
      result = await app.create(flags.includes("--apply"));
    } else if (command === "status") {
      useShipFixture();
      result = await app.status();
    } else if (command === "destroy") result = await destroy(flags.includes("--yes"));
    else throw new Error("usage: raildev-ship.ts repo | create [--apply] | status | destroy --yes");
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if ((command === "create" || command === "status") && !(result as { healthy: boolean }).healthy) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
