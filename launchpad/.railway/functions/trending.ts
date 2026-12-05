// Source of the `trending` cron function: recounts the tags in recent posts
// and replaces the list the API serves. Runs to completion and exits.
import { RedisClient, SQL } from "bun";

const WINDOW_HOURS = 24;
const MIN_POSTS = 2000; // a quiet day still gets a list: widen to the newest posts
const KEEP = 30;
const TAG = /(^|[^\p{L}\p{N}_&#])#([\p{L}_][\p{L}\p{N}_]{0,39})/gu;

const started = performance.now();
const sql = new SQL(process.env.DATABASE_URL!, { max: 1 });
const redis = new RedisClient(process.env.REDIS_URL!);
const send = (command: string, ...args: Array<string | number>) => redis.send(command, args.map(String));

let rows = await sql.unsafe(`select id, user_id, body from posts where created_at > now() - interval '${WINDOW_HOURS} hours' and body like '%#%' order by id desc limit 50000`);
let window = `last ${WINDOW_HOURS} hours`;
const [recent] = await sql.unsafe(`select count(*)::int as n from posts where created_at > now() - interval '${WINDOW_HOURS} hours'`);
let considered = Number(recent.n);
if (considered < MIN_POSTS) {
  rows = await sql.unsafe(`select id, user_id, body from (select id, user_id, body from posts order by id desc limit ${MIN_POSTS}) newest where body like '%#%'`);
  window = `newest ${MIN_POSTS} posts`;
  considered = MIN_POSTS;
}

// One vote per author per tag, so one loud account cannot make a trend.
const voters = new Map<string, Set<string>>();
for (const row of rows) {
  for (const match of String(row.body).matchAll(TAG)) {
    const tag = match[2]!.toLowerCase();
    if (!voters.has(tag)) voters.set(tag, new Set());
    voters.get(tag)!.add(String(row.user_id));
  }
}
const top = [...voters].map(([tag, authors]) => [tag, authors.size] as const).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, KEEP);

// Build beside the live list and swap, so readers never see it half-written.
await send("DEL", "trending:next");
if (top.length) {
  await send("ZADD", "trending:next", ...top.flatMap(([tag, count]) => [count, tag]));
  await send("RENAME", "trending:next", "trending:tags");
} else {
  await send("DEL", "trending:tags");
}
const runs = await send("HINCRBY", "trending:meta", "runs", 1);
await send("HSET", "trending:meta", "computed_at", new Date().toISOString(), "window", window, "window_posts", considered, "tagged_posts", rows.length, "by", process.env.RAILWAY_SERVICE_NAME ?? "trending");

console.log(`trending run #${runs}: ${top.length} tags from ${rows.length} tagged posts (${window}) in ${Math.round(performance.now() - started)} ms; top: ${top.slice(0, 5).map(([tag, count]) => `#${tag} ${count}`).join(", ") || "none"}`);
redis.close();
await sql.close();
