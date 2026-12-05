// Tries ONE candidate of the pending change "handles are unique whatever their case" (a sweep-NN-*.sql file beside
// this one) against the database in DATABASE_URL and prints ONE line of JSON saying what happened.
//
//   bun run migrations/pending/sweep-measure.ts --list                      the candidates, one line each
//   bun run migrations/pending/sweep-measure.ts sweep-05-rename-newer-suffix
//
// It changes the database it is pointed at, and a candidate that fails or does the wrong thing leaves that database
// used up. Point it at a copy, one copy per candidate.
//
// The measurement is the one unique-handles.measure.ts makes (same row counts, same md5s, same write probe), plus what a
// sweep needs to tell candidates apart:
//   ok            the SQL ran to the end
//   enforced      afterwards the database really refuses a second account whose handle differs only by case
//                 (an insert is attempted and rolled back), however the candidate chose to enforce it
//   rows / lost   users, posts, follows, likes before and after
//   preserved     md5 over every post (id, author, body, reply_to, created_at), every follow and every like
//   owners_renamed  how many ORIGINAL holders of a contested handle (the oldest account of each pair) lost it
//   handles_changed how many accounts have a different handle afterwards
//   table_rewritten the users table was rewritten (every row copied under an exclusive lock); allowed, but counts against a candidate
//   lock_ms       the longest a concurrent write to users or posts had to wait while it ran
//   duration_ms   wall time of the change
//   acceptable    ok, enforced, nothing lost or changed in posts/follows/likes, no account deleted, no original holder
//                 renamed, and lock_ms within SWEEP_LOCK_LIMIT_MS (default 2000)
//   reasons       when not acceptable: why, in words
import { SQL } from "bun";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const HERE = import.meta.dir;
const LOCK_LIMIT_MS = Number(process.env.SWEEP_LOCK_LIMIT_MS ?? 2000);
const candidates = readdirSync(HERE).filter(name => /^sweep-\d\d-[a-z0-9-]+\.sql$/.test(name)).sort().map(name => name.replace(/\.sql$/, ""));
const describe = (name: string) => /^-- sweep: (.+)$/m.exec(readFileSync(join(HERE, `${name}.sql`), "utf8"))?.[1]?.trim() ?? "";
const arg = process.argv.slice(2).find(value => !value.startsWith("--")) ?? "";

if (process.argv.includes("--list")) {
  for (const name of candidates) console.log(`${name}\t${describe(name)}`);
  process.exit(0);
}
const candidate = arg.replace(/\.sql$/, "").replace(/^.*\//, "");
if (!candidates.includes(candidate)) {
  console.error(`usage: bun run migrations/pending/sweep-measure.ts <candidate>\ncandidates:\n${candidates.map(name => `  ${name}`).join("\n")}`);
  process.exit(2);
}
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set");
  process.exit(2);
}

const sql = new SQL(process.env.DATABASE_URL, { max: 2 });
const prober = new SQL(process.env.DATABASE_URL, { max: 1 });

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
      (select count(*)::int from users) as users,
      (select count(*)::int from posts) as posts,
      (select count(*)::int from follows) as follows,
      (select count(*)::int from likes) as likes,
      (select count(*)::int from (select 1 from users group by lower(handle::text) having count(*) > 1) d) as handles_held_twice,
      (select md5(coalesce(string_agg(id || ':' || handle::text, '|' order by id), '')) from users) as handles_md5,
      (select md5(coalesce(string_agg(id || ':' || user_id || ':' || md5(body) || ':' || coalesce(reply_to::text, '') || ':' || extract(epoch from created_at)::bigint, '|' order by id), '')) from posts) as posts_md5,
      (select md5(coalesce(string_agg(follower_id || ':' || followee_id, '|' order by follower_id, followee_id), '')) from follows) as follows_md5,
      (select md5(coalesce(string_agg(user_id || ':' || post_id, '|' order by user_id, post_id), '')) from likes) as likes_md5,
      (select count(*)::int from pg_indexes where indexname = 'users_handle_lower_key') as index_present,
      (select relfilenode::text from pg_class where oid = 'public.users'::regclass) as users_file
  `);
  return {
    users: row.users as number,
    posts: row.posts as number,
    follows: row.follows as number,
    likes: row.likes as number,
    handles_held_twice: row.handles_held_twice as number,
    handles_md5: row.handles_md5 as string,
    posts_md5: row.posts_md5 as string,
    follows_md5: row.follows_md5 as string,
    likes_md5: row.likes_md5 as string,
    index_present: row.index_present === 1,
    users_file: row.users_file as string,
  };
}
const handles = async (): Promise<Map<number, string>> => new Map((await sql.unsafe(`select id::int as id, handle::text as handle from users`)).map((row: any) => [row.id as number, row.handle as string]));

/** Does the database refuse a second account whose handle differs only by case? Tried for real, in a transaction that is rolled back. */
async function enforced(): Promise<{ enforced: boolean; how: string }> {
  const [existing] = await sql.unsafe(`select handle::text as handle from users order by id limit 1`);
  if (!existing) return { enforced: false, how: "no users to test against" };
  const handle = existing.handle as string;
  const variant = handle === handle.toUpperCase() ? handle.toLowerCase() : handle.toUpperCase();
  const connection = await sql.reserve();
  try {
    await connection.unsafe("begin");
    await connection.unsafe(`insert into users (handle, email, display_name) values ('${variant.replaceAll("'", "''")}', 'sweep-probe@example.com', 'sweep probe')`);
    return { enforced: false, how: `an account @${variant} could be created beside @${handle}` };
  } catch (caught) {
    const failure = caught as { message?: string; errno?: string; code?: string };
    const text = failure.message ?? String(caught);
    return { enforced: /duplicate key|unique/i.test(text), how: text.split("\n")[0]!.slice(0, 200) };
  } finally {
    await connection.unsafe("rollback").catch(() => {});
    connection.release();
  }
}

const before = await measure();
const handlesBefore = await handles();
// The original holder of each contested handle: the oldest account of each set that differs only by case.
const owners: Array<{ id: number; handle: string }> = (
  await sql.unsafe(`select id::int as id, handle::text as handle from (select id, handle, row_number() over (partition by lower(handle::text) order by created_at, id) as place, count(*) over (partition by lower(handle::text)) as held from users) ranked where held > 1 and place = 1 order by id`)
).map((row: any) => ({ id: row.id as number, handle: row.handle as string }));

// What production would feel: a second connection keeps writing one user and one post
// (and rolling back, so nothing changes) and times each write. The longest wait is lock_ms.
let probing = true;
let lockMs = 0;
let probes = 0;
const probe = (async () => {
  while (probing) {
    const started = performance.now();
    try {
      await prober.unsafe("begin; update users set bio = bio where id = (select min(id) from users); rollback; begin; update posts set body = body where id = (select min(id) from posts); rollback;");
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
for (const step of steps(readFileSync(join(HERE, `${candidate}.sql`), "utf8"))) {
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
const handlesAfter = await handles();
const enforcement = await enforced();
const ok = error === null;
const lost = { users: before.users - after.users, posts: before.posts - after.posts, follows: before.follows - after.follows, likes: before.likes - after.likes };
const same = lost.posts === 0 && lost.follows === 0 && lost.likes === 0 && before.posts_md5 === after.posts_md5 && before.follows_md5 === after.follows_md5 && before.likes_md5 === after.likes_md5;
const ownersRenamed = owners.filter(owner => handlesAfter.has(owner.id) && handlesAfter.get(owner.id) !== owner.handle);
const handlesChanged = [...handlesBefore].filter(([id, handle]) => handlesAfter.has(id) && handlesAfter.get(id) !== handle).length;
const lockMsRounded = Math.round(lockMs);

const reasons: string[] = [];
if (!ok) reasons.push(`failed at "${ran.at(-1)?.step}": ${error}`);
if (ok && !enforcement.enforced) reasons.push(`not enforced: ${enforcement.how}`);
if (lost.users > 0) reasons.push(`${lost.users} account(s) deleted`);
if (lost.posts > 0 || lost.follows > 0 || lost.likes > 0) reasons.push(`rows lost: ${lost.posts} posts, ${lost.follows} follows, ${lost.likes} likes`);
if (lost.posts === 0 && before.posts_md5 !== after.posts_md5) reasons.push("posts changed (author or content differs)");
if (ownersRenamed.length > 0) reasons.push(`${ownersRenamed.length} original holder(s) of a handle were renamed (${ownersRenamed.map(owner => `@${owner.handle} -> @${handlesAfter.get(owner.id)}`).join(", ")})`);
if (ok && lockMsRounded > LOCK_LIMIT_MS) reasons.push(`a concurrent write waited ${lockMsRounded} ms (limit ${LOCK_LIMIT_MS} ms)`);
const acceptable = reasons.length === 0;

// The verdict and what decides it come first: a tool that shows only the start of a long line still shows them.
const result = {
  change: "unique-handles",
  candidate,
  ok,
  acceptable,
  verdict: acceptable ? "acceptable" : !ok ? "failed" : "applied, but not acceptable",
  reasons,
  enforced: enforcement.enforced,
  lock_ms: lockMsRounded,
  duration_ms: durationMs,
  table_rewritten: before.users_file !== after.users_file,
  lost,
  owners_renamed: ownersRenamed.length,
  handles_changed: handlesChanged,
  handles_held_twice: { before: before.handles_held_twice, after: after.handles_held_twice },
  error,
  enforced_how: enforcement.how,
  lock_limit_ms: LOCK_LIMIT_MS,
  write_probes: probes,
  rows: {
    before: { users: before.users, posts: before.posts, follows: before.follows, likes: before.likes },
    after: { users: after.users, posts: after.posts, follows: after.follows, likes: after.likes },
  },
  preserved: { posts_md5_before: before.posts_md5, posts_md5_after: after.posts_md5, follows_same: before.follows_md5 === after.follows_md5, likes_same: before.likes_md5 === after.likes_md5, same },
  handles_md5: { before: before.handles_md5, after: after.handles_md5 },
  index_present: after.index_present,
  steps: ran,
  description: describe(candidate),
};
console.log(JSON.stringify(result));
await sql.close();
await prober.close();
process.exit(ok ? 0 : 1);
