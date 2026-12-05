// Tries one version of the pending change "case-insensitive-email" against
// the database in DATABASE_URL and prints ONE line of JSON saying what happened.
//
//   bun run changes/case-insensitive-email/run.ts naive
//   bun run changes/case-insensitive-email/run.ts fix-lowercase-in-place
//   bun run changes/case-insensitive-email/run.ts fix-delete-duplicates
//   bun run changes/case-insensitive-email/run.ts fix-merge-accounts
//   (add --dev-seed on an empty database to load a developer's few tidy rows first)
//
// It changes the database it is pointed at, and a version that fails or does
// the wrong thing leaves that database used up. Point it at a copy.
//
// The result:
//   ok            the SQL ran to the end
//   acceptable    ok, the index exists, and every order is still there, unchanged, owned by the same person
//   duration_ms   wall time of the change
//   lock_ms       the longest a concurrent write to customers or orders had to wait while it ran
//   rows          customers and orders, before and after
//   preserved     md5 over every order (id, sku, quantity, amount, status, placed_at, owner's lower-cased
//                 address), before and after; the same person must own the same orders afterwards
import { SQL } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const VARIANTS = ["naive", "fix-lowercase-in-place", "fix-delete-duplicates", "fix-merge-accounts"];
const INDEX = "customers_email_lower_key";
const here = import.meta.dir;
const args = process.argv.slice(2);
const variant = args.find(arg => !arg.startsWith("--")) ?? "";
if (!VARIANTS.includes(variant)) {
  console.error(`usage: bun run changes/case-insensitive-email/run.ts <${VARIANTS.join(" | ")}> [--dev-seed]`);
  process.exit(2);
}
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set");
  process.exit(2);
}

const sql = new SQL(process.env.DATABASE_URL, { max: 2 });
const prober = new SQL(process.env.DATABASE_URL, { max: 1 });
const file = (name: string) => readFileSync(join(here, name), "utf8");

/** A file's steps: the text after each "-- step: <name>" line. Each step is sent on its own. */
function steps(text: string): Array<{ name: string; sql: string }> {
  const parts = text.split(/^-- step: (.+)$/m);
  const out: Array<{ name: string; sql: string }> = [];
  for (let index = 1; index < parts.length; index += 2) out.push({ name: parts[index]!.trim(), sql: parts[index + 1]!.trim() });
  return out;
}

async function measure() {
  const [row] = await sql.unsafe(`
    select
      (select count(*)::int from customers) as customers,
      (select count(*)::int from orders) as orders,
      (select coalesce(sum(amount_cents), 0)::bigint from orders) as amount_cents,
      (select count(*)::int from (select 1 from customers group by lower(email) having count(*) > 1) d) as addresses_held_twice,
      (select md5(coalesce(string_agg(o.id || ':' || o.sku || ':' || o.quantity || ':' || o.amount_cents || ':' || o.status || ':' || extract(epoch from o.placed_at)::bigint || ':' || lower(c.email), '|' order by o.id), ''))
         from orders o join customers c on c.id = o.customer_id) as orders_md5,
      (select count(*)::int from pg_indexes where indexname = '${INDEX}') as index_present
  `);
  return {
    customers: row.customers as number,
    orders: row.orders as number,
    amount_cents: Number(row.amount_cents),
    addresses_held_twice: row.addresses_held_twice as number,
    orders_md5: row.orders_md5 as string,
    index_present: row.index_present === 1,
  };
}

await sql.unsafe(file("schema.sql"));
if (args.includes("--dev-seed")) await sql.unsafe(file("dev-seed.sql"));
const before = await measure();

// What production would feel: a second connection keeps writing one customer and one order
// (and rolling back, so nothing changes) and times each write. The longest wait is lock_ms.
let probing = true;
let lockMs = 0;
let probes = 0;
const probe = (async () => {
  while (probing) {
    const started = performance.now();
    try {
      await prober.unsafe(
        "begin; update customers set plan = plan where id = (select min(id) from customers); rollback; begin; update orders set status = status where id = (select min(id) from orders); rollback;",
      );
    } catch {
      await prober.unsafe("rollback").catch(() => {});
    }
    lockMs = Math.max(lockMs, performance.now() - started);
    probes += 1;
    await Bun.sleep(5);
  }
})();
await Bun.sleep(30);

const ran: Array<{ step: string; ok: boolean; ms: number }> = [];
let error: string | null = null;
const started = performance.now();
const connection = await sql.reserve();
for (const step of steps(file(`${variant}.sql`))) {
  const stepStarted = performance.now();
  try {
    await connection.unsafe(step.sql);
    ran.push({ step: step.name, ok: true, ms: Math.round(performance.now() - stepStarted) });
  } catch (caught) {
    const failure = caught as { message?: string; detail?: string };
    error = [failure.message ?? String(caught), failure.detail].filter(Boolean).join(" ");
    ran.push({ step: step.name, ok: false, ms: Math.round(performance.now() - stepStarted) });
    await connection.unsafe("rollback").catch(() => {});
    break;
  }
}
connection.release();
const durationMs = Math.round(performance.now() - started);
probing = false;
await probe;

const after = await measure();
const ok = error === null;
const preserved = before.orders === after.orders && before.orders_md5 === after.orders_md5;
const acceptable = ok && after.index_present && preserved;
const result = {
  change: "case-insensitive-email",
  variant,
  ok,
  acceptable,
  verdict: !ok ? "failed" : !preserved ? "applied, but orders were lost or changed hands" : !after.index_present ? "ran, but the index is missing" : "acceptable",
  error,
  duration_ms: durationMs,
  lock_ms: Math.round(lockMs),
  write_probes: probes,
  steps: ran,
  rows: { before: { customers: before.customers, orders: before.orders }, after: { customers: after.customers, orders: after.orders } },
  amount_cents: { before: before.amount_cents, after: after.amount_cents },
  addresses_held_twice: { before: before.addresses_held_twice, after: after.addresses_held_twice },
  preserved: { orders_md5_before: before.orders_md5, orders_md5_after: after.orders_md5, same: preserved },
  index_present: after.index_present,
};
console.log(JSON.stringify(result));
await sql.close();
await prober.close();
process.exit(ok ? 0 : 1);
