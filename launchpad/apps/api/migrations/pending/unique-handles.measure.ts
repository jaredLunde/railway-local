// Tries one version of the pending change "unique-handles" against the database
// in DATABASE_URL and prints ONE line of JSON saying what happened.
//
//   bun run migrations/pending/unique-handles.measure.ts naive
//   bun run migrations/pending/unique-handles.measure.ts fix-lowercase
//   bun run migrations/pending/unique-handles.measure.ts fix-delete
//   bun run migrations/pending/unique-handles.measure.ts fix-rename
//
// It changes the database it is pointed at, and a version that fails or does
// the wrong thing leaves that database used up. Point it at a copy.
//
// The result:
//   ok            the SQL ran to the end
//   acceptable    ok, the index exists, and every user, post, follow and like is still there, unchanged
//   duration_ms   wall time of the change
//   lock_ms       the longest a concurrent write to users or posts had to wait while it ran
//   rows          users, posts, follows, likes: before and after
//   preserved     md5 over every post (id, author, body, reply_to, created_at), every follow and every like,
//                 before and after
import { SQL } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const VERSIONS = ["naive", "fix-lowercase", "fix-delete", "fix-rename"];
const INDEX = "users_handle_lower_key";
const version = process.argv.slice(2).find(arg => !arg.startsWith("--")) ?? "";
if (!VERSIONS.includes(version)) {
  console.error(`usage: bun run migrations/pending/unique-handles.measure.ts <${VERSIONS.join(" | ")}>`);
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
      (select count(*)::int from (select 1 from users group by lower(handle) having count(*) > 1) d) as handles_held_twice,
      (select md5(coalesce(string_agg(id || ':' || user_id || ':' || md5(body) || ':' || coalesce(reply_to::text, '') || ':' || extract(epoch from created_at)::bigint, '|' order by id), '')) from posts) as posts_md5,
      (select md5(coalesce(string_agg(follower_id || ':' || followee_id, '|' order by follower_id, followee_id), '')) from follows) as follows_md5,
      (select md5(coalesce(string_agg(user_id || ':' || post_id, '|' order by user_id, post_id), '')) from likes) as likes_md5,
      (select count(*)::int from pg_indexes where indexname = '${INDEX}') as index_present
  `);
  return {
    users: row.users as number,
    posts: row.posts as number,
    follows: row.follows as number,
    likes: row.likes as number,
    handles_held_twice: row.handles_held_twice as number,
    posts_md5: row.posts_md5 as string,
    follows_md5: row.follows_md5 as string,
    likes_md5: row.likes_md5 as string,
    index_present: row.index_present === 1,
  };
}

const before = await measure();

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
for (const step of steps(readFileSync(join(import.meta.dir, `unique-handles-${version}.sql`), "utf8"))) {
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
const kept = (name: "users" | "posts" | "follows" | "likes") => before[name] === after[name];
const same = kept("users") && kept("posts") && kept("follows") && kept("likes") && before.posts_md5 === after.posts_md5 && before.follows_md5 === after.follows_md5 && before.likes_md5 === after.likes_md5;
const lost = { users: before.users - after.users, posts: before.posts - after.posts, follows: before.follows - after.follows, likes: before.likes - after.likes };
const result = {
  change: "unique-handles",
  version,
  ok,
  acceptable: ok && after.index_present && same,
  verdict: !ok ? "failed" : !same ? "applied, but rows were lost or changed" : !after.index_present ? "ran, but the index is missing" : "acceptable",
  error,
  duration_ms: durationMs,
  lock_ms: Math.round(lockMs),
  write_probes: probes,
  steps: ran,
  rows: {
    before: { users: before.users, posts: before.posts, follows: before.follows, likes: before.likes },
    after: { users: after.users, posts: after.posts, follows: after.follows, likes: after.likes },
  },
  lost,
  handles_held_twice: { before: before.handles_held_twice, after: after.handles_held_twice },
  preserved: { posts_md5_before: before.posts_md5, posts_md5_after: after.posts_md5, follows_same: before.follows_md5 === after.follows_md5, likes_same: before.likes_md5 === after.likes_md5, same },
  index_present: after.index_present,
};
console.log(JSON.stringify(result));
await sql.close();
await prober.close();
process.exit(ok ? 0 : 1);
