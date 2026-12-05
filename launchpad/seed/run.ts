// Applies the seed to whatever DATABASE_URL points at and prints what is there.
//
//   bun launchpad/seed/run.ts --scale production     5,000 users, 200,000 posts, 150,000 follows, 600,000 likes
//   bun launchpad/seed/run.ts --scale small          300 users, 3,000 posts, 2,400 follows, 9,000 likes
//   bun launchpad/seed/run.ts --users 50 --posts 400 --follows 300 --likes 900
//   bun launchpad/seed/run.ts --check                counts and checksums only, change nothing
//
// Options: --reset empties the four tables first (a seed refuses to run over
// existing rows otherwise); --json prints one JSON line. The schema must
// already be there (the API's pre-deploy migration creates it).
import { SQL } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SCALES: Record<string, { users: number; posts: number; follows: number; likes: number }> = {
  production: { users: 5000, posts: 200_000, follows: 150_000, likes: 600_000 },
  small: { users: 300, posts: 3000, follows: 2400, likes: 9000 },
};

const args = process.argv.slice(2);
const has = (name: string) => args.includes(name);
const value = (name: string) => (has(name) ? args[args.indexOf(name) + 1] : undefined);
const json = has("--json");
const say = (text: string) => {
  if (!json) console.log(text);
};

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set");
  process.exit(2);
}
const scaleName = value("--scale") ?? "production";
const scale = { ...(SCALES[scaleName] ?? SCALES.production!) };
if (value("--scale") && !SCALES[scaleName]) {
  console.error(`unknown --scale ${scaleName}; use one of: ${Object.keys(SCALES).join(", ")}`);
  process.exit(2);
}
for (const name of ["users", "posts", "follows", "likes"] as const) {
  const given = value(`--${name}`);
  if (given !== undefined) {
    if (!/^\d+$/.test(given) || Number(given) < 1) {
      console.error(`--${name} takes a positive whole number`);
      process.exit(2);
    }
    scale[name] = Number(given);
  }
}
if (scale.users < 2) {
  console.error("a seed needs at least 2 users");
  process.exit(2);
}

const sql = new SQL(process.env.DATABASE_URL, { max: 1 });

/** Row count and an md5 over the ordered keys of each table: equal output means equal rows. */
async function summary() {
  const [row] = await sql.unsafe(`
    select (select count(*) from users)::int as users,
           (select md5(coalesce(string_agg(id::text, ',' order by id), '')) from users) as users_md5,
           (select count(*) from posts)::int as posts,
           (select md5(coalesce(string_agg(id::text, ',' order by id), '')) from posts) as posts_md5,
           (select count(*) from follows)::int as follows,
           (select md5(coalesce(string_agg(follower_id::text || '>' || followee_id::text, ',' order by follower_id, followee_id), '')) from follows) as follows_md5,
           (select count(*) from likes)::int as likes,
           (select md5(coalesce(string_agg(user_id::text || '>' || post_id::text, ',' order by user_id, post_id), '')) from likes) as likes_md5,
           (select md5(coalesce(string_agg(id::text || ':' || user_id::text || ':' || coalesce(reply_to::text, '') || ':' || body, '|' order by id), '')) from posts) as content_md5,
           (select md5(coalesce(string_agg(id::text || ':' || handle || ':' || email || ':' || display_name, '|' order by id), '')) from users) as people_md5`);
  return {
    users: { count: Number(row.users), md5: row.users_md5 as string },
    posts: { count: Number(row.posts), md5: row.posts_md5 as string },
    follows: { count: Number(row.follows), md5: row.follows_md5 as string },
    likes: { count: Number(row.likes), md5: row.likes_md5 as string },
    // Not only which rows, but what they say.
    content: { posts_md5: row.content_md5 as string, users_md5: row.people_md5 as string },
  };
}

function print(result: Awaited<ReturnType<typeof summary>>) {
  for (const table of ["users", "posts", "follows", "likes"] as const) say(`  ${table.padEnd(8)} ${String(result[table].count).padStart(8)}   md5(ids) ${result[table].md5}`);
  say(`  content  posts ${result.content.posts_md5}   users ${result.content.users_md5}`);
}

let code = 0;
try {
  if (has("--check")) {
    const result = await summary();
    if (json) console.log(JSON.stringify({ ok: true, seeded: false, ...result }));
    else print(result);
  } else {
    const [existing] = await sql.unsafe(`select (select count(*) from users)::int + (select count(*) from posts)::int as rows`);
    if (Number(existing.rows) > 0) {
      if (!has("--reset")) throw new Error(`the database already holds ${existing.rows} users and posts; pass --reset to replace them, or --check to look`);
      say("emptying users, posts, follows, likes");
      await sql.unsafe(`truncate likes, follows, posts, users restart identity cascade`);
    }
    const text = readFileSync(join(import.meta.dir, "seed.sql"), "utf8").replace(/:(users|posts|follows|likes)\b/g, (_, name: keyof typeof scale) => String(scale[name]));
    say(`seeding ${scale.users} users, ${scale.posts} posts, ${scale.follows} follows, ${scale.likes} likes`);
    const started = performance.now();
    await sql.unsafe("begin");
    try {
      await sql.unsafe(text);
      await sql.unsafe("commit");
    } catch (error) {
      await sql.unsafe("rollback").catch(() => {});
      throw error;
    }
    const duration = Math.round(performance.now() - started);
    const result = await summary();
    if (json) console.log(JSON.stringify({ ok: true, seeded: true, scale, duration_ms: duration, ...result }));
    else {
      say(`seeded in ${(duration / 1000).toFixed(1)} s`);
      print(result);
    }
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (json) console.log(JSON.stringify({ ok: false, error: message }));
  else console.error(`seed failed: ${message}`);
  code = 1;
}
await sql.close();
process.exit(code);
