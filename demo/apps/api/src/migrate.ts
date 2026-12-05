// Pre-deploy command: runs to completion before the API starts.
import { SQL } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const sql = new SQL(process.env.DATABASE_URL!);

await sql`
  create table if not exists notes (
    id bigserial primary key,
    text text not null,
    created_at timestamptz not null default now(),
    created_by text not null,
    processed_at timestamptz,
    processed_by text,
    object_key text
  )
`;
await sql`
  create table if not exists heartbeats (
    id bigserial primary key,
    source text not null,
    at timestamptz not null default now()
  )
`;
await sql`
  create table if not exists migrations (
    id bigserial primary key,
    ran_at timestamptz not null default now()
  )
`;
const [run] = await sql`insert into migrations default values returning id`;
console.log(`migrations applied (run #${run.id})`);
await sql.close();

// A change under trial. Nothing happens unless changes/ACTIVE exists (it is never
// committed): it holds "<change> <version> [--flag]", for example "case-insensitive-email naive",
// and the pre-deploy then applies that version and prints its one-line JSON result.
// A version that fails stops the deploy, as a failed migration would.
const active = join(import.meta.dir, "..", "changes", "ACTIVE");
if (existsSync(active)) {
  const [change = "", version = "", ...flags] = readFileSync(active, "utf8").trim().split(/\s+/);
  if (!/^[a-z0-9-]+$/.test(change) || !/^[a-z0-9-]+$/.test(version) || flags.some(flag => !/^--[a-z-]+$/.test(flag))) throw new Error(`changes/ACTIVE must hold "<change> <version>", got "${change} ${version}"`);
  const tried = Bun.spawnSync(["bun", "run", join("changes", change, "run.ts"), version, ...flags], { cwd: join(import.meta.dir, ".."), stdout: "inherit", stderr: "inherit" });
  if (tried.exitCode !== 0) process.exit(tried.exitCode ?? 1);
}
