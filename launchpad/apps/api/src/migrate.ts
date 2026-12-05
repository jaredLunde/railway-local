// Pre-deploy command: applies the numbered migrations in ../migrations, in
// order, each exactly once, and exits. Safe to run again and from two places
// at once (an advisory lock serialises runners).
//
//   bun run src/migrate.ts                         apply what is not applied yet
//   bun run src/migrate.ts --status [--json]       what is applied, what is not
//   bun run src/migrate.ts --pending <name> [--json]
//       run migrations/pending/<name>.sql against DATABASE_URL on request and
//       print {ok, duration_ms, error?}. Never recorded in schema_migrations.
import { SQL } from "bun";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { splitSteps } from "./lib.ts";

const DIR = join(import.meta.dir, "..", "migrations");
const args = process.argv.slice(2);
const json = args.includes("--json");
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set");
  process.exit(2);
}
// One connection: a pending step may open a transaction and close it later.
const sql = new SQL(process.env.DATABASE_URL, { max: 1 });
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function numbered(): Array<{ version: number; name: string; file: string }> {
  return readdirSync(DIR)
    .filter(file => /^\d{3}_[a-z0-9_]+\.sql$/.test(file))
    .sort()
    .map(file => ({ version: Number(file.slice(0, 3)), name: file.replace(/\.sql$/, ""), file: join(DIR, file) }));
}

async function applied(): Promise<Set<number>> {
  await sql`
    create table if not exists schema_migrations (
      version integer primary key,
      name text not null,
      applied_at timestamptz not null default now()
    )
  `;
  const rows = await sql`select version from schema_migrations`;
  return new Set(rows.map((row: { version: number }) => Number(row.version)));
}

async function migrate(): Promise<void> {
  await sql`select pg_advisory_lock(727001)`;
  try {
    const done = await applied();
    let ran = 0;
    for (const migration of numbered()) {
      if (done.has(migration.version)) continue;
      const started = performance.now();
      const text = readFileSync(migration.file, "utf8");
      await sql.unsafe("begin");
      try {
        await sql.unsafe(text);
        await sql`insert into schema_migrations (version, name) values (${migration.version}, ${migration.name})`;
        await sql.unsafe("commit");
      } catch (error) {
        await sql.unsafe("rollback").catch(() => {});
        throw new Error(`${migration.name} failed: ${message(error)}`);
      }
      ran += 1;
      console.log(`migrated ${migration.name} in ${Math.round(performance.now() - started)} ms`);
    }
    const [row] = await sql`select coalesce(max(version), 0)::int as version, count(*)::int as count from schema_migrations`;
    console.log(ran ? `schema at version ${row.version} (${ran} applied now)` : `schema already at version ${row.version}, nothing to apply`);
  } finally {
    await sql`select pg_advisory_unlock(727001)`;
  }
}

async function status(): Promise<void> {
  const done = await applied();
  const pendingDir = join(DIR, "pending");
  const body = {
    applied: numbered().filter(migration => done.has(migration.version)).map(migration => migration.name),
    unapplied: numbered().filter(migration => !done.has(migration.version)).map(migration => migration.name),
    pending: existsSync(pendingDir) ? readdirSync(pendingDir).filter(file => file.endsWith(".sql")).map(file => file.replace(/\.sql$/, "")).sort() : [],
  };
  if (json) console.log(JSON.stringify(body));
  else console.log(`applied: ${body.applied.join(", ") || "none"}\nunapplied: ${body.unapplied.join(", ") || "none"}\npending (not run by default): ${body.pending.join(", ") || "none"}`);
}

async function pending(name: string): Promise<number> {
  const started = performance.now();
  const steps: Array<{ name: string; ok: boolean; duration_ms: number }> = [];
  let error: string | undefined;
  try {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error(`"${name}" is not a pending migration name`);
    const file = join(DIR, "pending", `${name.replace(/\.sql$/, "")}.sql`);
    if (!existsSync(file)) throw new Error(`no such pending migration: migrations/pending/${name}.sql`);
    for (const step of splitSteps(readFileSync(file, "utf8"))) {
      const stepStarted = performance.now();
      try {
        await sql.unsafe(step.sql);
        steps.push({ name: step.name, ok: true, duration_ms: Math.round(performance.now() - stepStarted) });
        if (!json) console.log(`ok    ${step.name} (${steps.at(-1)!.duration_ms} ms)`);
      } catch (caught) {
        steps.push({ name: step.name, ok: false, duration_ms: Math.round(performance.now() - stepStarted) });
        // A step that failed inside its own `begin` leaves the session in an aborted transaction.
        await sql.unsafe("rollback").catch(() => {});
        throw new Error(`step "${step.name}": ${message(caught)}`);
      }
    }
  } catch (caught) {
    error = message(caught);
  }
  const result = { ok: !error, name, duration_ms: Math.round(performance.now() - started), steps, ...(error ? { error } : {}) };
  if (json) console.log(JSON.stringify(result));
  else console.log(result.ok ? `pending migration ${name} applied in ${result.duration_ms} ms (not recorded in schema_migrations)` : `pending migration ${name} FAILED after ${result.duration_ms} ms: ${error}`);
  return result.ok ? 0 : 1;
}

let code = 0;
try {
  const name = flag("--pending");
  if (args.includes("--pending")) code = await pending(name ?? "");
  else if (args.includes("--status")) await status();
  else await migrate();
} catch (error) {
  console.error(message(error));
  code = 1;
}
await sql.close();
process.exit(code);
