// Launchpad API. Every dependency arrives through a variable the IaC file wires up.
import { RedisClient, S3Client, SQL } from "bun";
import { hostname } from "node:os";
import { HttpError, LIMITS, cleanEmail, cleanHandle, cleanText, extractTags, hostOf, isMediaKey, mediaType, pageCursor, pageLimit, signToken, sniffImage, verifyToken } from "./lib.ts";

const env = process.env;
for (const name of ["DATABASE_URL", "REDIS_URL", "SESSION_SECRET"]) {
  if (!env[name]) {
    console.error(`${name} is not set; refusing to start`);
    process.exit(1);
  }
}
const sql = new SQL(env.DATABASE_URL!, { max: 8 });
const redis = new RedisClient(env.REDIS_URL!);
const bucket = env.BUCKET_NAME
  ? new S3Client({
      bucket: env.BUCKET_NAME,
      endpoint: env.BUCKET_ENDPOINT!,
      accessKeyId: env.BUCKET_ACCESS_KEY_ID!,
      secretAccessKey: env.BUCKET_SECRET_ACCESS_KEY!,
      region: env.BUCKET_REGION || "auto",
    })
  : null;
const SECRET = env.SESSION_SECRET!;
const DEMO_PASSWORD = env.DEMO_PASSWORD || "launchpad";
// Hashed once at boot, so a seeded sign-in is verified the way a real one is.
const demoHash = await Bun.password.hash(DEMO_PASSWORD);
const replica = hostname();
const started = Date.now();
const QUEUE = "queue:posts";
const WARM = 400; // posts put in a timeline cache when it is built from Postgres

const r = (command: string, ...args: Array<string | number>) => redis.send(command, args.map(String));
const q = (text: string, params: unknown[] = []) => sql.unsafe(text, params) as Promise<any[]>;

const cors = {
  "access-control-allow-origin": env.WEB_ORIGIN ?? "",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
  vary: "origin",
};
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers: { ...cors, "cache-control": "no-store", "x-served-by": replica, ...headers } });

// ---------------------------------------------------------------- rows

interface Viewer {
  id: number;
  handle: string;
}

const media = (key: string | null) => (key ? `/media/${key}` : null);

function userOut(row: any) {
  return {
    id: Number(row.id),
    handle: row.handle as string,
    display_name: row.display_name as string,
    bio: (row.bio as string | null) ?? "",
    avatar_url: media(row.avatar_key),
    created_at: row.created_at,
  };
}

function postOut(row: any) {
  return {
    id: Number(row.id),
    body: row.body as string,
    reply_to: row.reply_to === null ? null : Number(row.reply_to),
    reply_to_handle: (row.reply_to_handle as string | null) ?? null,
    media_url: media(row.media_key),
    thumb_url: row.media_key ? `/media/${row.media_key}?size=thumb` : null,
    created_at: row.created_at,
    like_count: Number(row.like_count),
    reply_count: Number(row.reply_count),
    liked: Boolean(row.liked),
    author: { id: Number(row.author_id), handle: row.handle as string, display_name: row.display_name as string, avatar_url: media(row.avatar_key) },
  };
}

// `viewer` is an integer this process verified, so it is safe to inline.
const postSelect = (viewer: number | null) => `
  select p.id, p.body, p.reply_to, p.media_key, p.created_at,
         u.id as author_id, u.handle, u.display_name, u.avatar_key,
         (select count(*) from likes l where l.post_id = p.id)::int as like_count,
         (select count(*) from posts c where c.reply_to = p.id)::int as reply_count,
         (select pu.handle from posts pp join users pu on pu.id = pp.user_id where pp.id = p.reply_to) as reply_to_handle,
         ${viewer ? `exists(select 1 from likes l where l.post_id = p.id and l.user_id = ${Math.trunc(viewer)})` : "false"} as liked
  from posts p join users u on u.id = p.user_id`;

function page(rows: any[], limit: number) {
  const posts = rows.slice(0, limit).map(postOut);
  return { posts, next_cursor: rows.length > limit && posts.length ? String(posts.at(-1)!.id) : null };
}

async function postsByIds(ids: number[], viewer: number | null) {
  if (!ids.length) return [];
  const rows = await q(`${postSelect(viewer)} where p.id in (${ids.map(id => Math.trunc(id)).join(",")}) order by p.id desc`);
  return rows;
}

/** Exact handle first; a different case finds the oldest account with that name. */
async function findUser(handle: string): Promise<any | null> {
  const exact = await q(`select * from users where handle = $1`, [handle]);
  if (exact.length) return exact[0];
  const loose = await q(`select * from users where lower(handle) = lower($1) order by created_at, id limit 1`, [handle]);
  return loose[0] ?? null;
}

// ---------------------------------------------------------------- auth

async function viewerOf(request: Request): Promise<Viewer | null> {
  const header = request.headers.get("authorization") ?? "";
  const id = verifyToken(SECRET, header.startsWith("Bearer ") ? header.slice(7) : null);
  if (!id) return null;
  const rows = await q(`select id, handle from users where id = $1`, [id]);
  return rows.length ? { id: Number(rows[0].id), handle: rows[0].handle } : null;
}

function need(viewer: Viewer | null): Viewer {
  if (!viewer) throw new HttpError(401, "sign_in_required", "Sign in to do that. Guests can read everything.");
  return viewer;
}

async function body(request: Request): Promise<Record<string, unknown>> {
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/json")) return ((await request.json()) ?? {}) as Record<string, unknown>;
    if (type.includes("multipart/form-data") || type.includes("application/x-www-form-urlencoded")) return Object.fromEntries((await request.formData()).entries());
  } catch {
    throw new HttpError(400, "bad_body", "The request body could not be read.");
  }
  return {};
}

async function limitRate(name: string, id: number, perMinute: number): Promise<void> {
  const key = `rl:${name}:${id}:${Math.floor(Date.now() / 60_000)}`;
  const count = Number(await r("INCR", key));
  if (count === 1) await r("EXPIRE", key, 90);
  if (count > perMinute) throw new HttpError(429, "slow_down", "That is a lot at once. Try again in a minute.");
}

async function signIn(request: Request) {
  const input = await body(request);
  const handle = String(input.handle ?? "").trim().replace(/^@/, "");
  const password = String(input.password ?? "");
  const wrong = new HttpError(401, "wrong_credentials", "That handle and password do not match an account.");
  if (!handle || !password || password.length > 200) throw wrong;
  const user = await findUser(handle);
  if (!user) {
    await Bun.password.verify(password, demoHash); // same work either way
    throw wrong;
  }
  const [credential] = await q(`select password_hash from credentials where user_id = $1`, [user.id]);
  const ok = await Bun.password.verify(password, credential?.password_hash ?? demoHash);
  if (!ok) throw wrong;
  return json({ token: signToken(SECRET, Number(user.id)), user: userOut(user) });
}

async function signUp(request: Request) {
  const input = await body(request);
  const handle = cleanHandle(input.handle);
  const email = cleanEmail(input.email);
  const displayName = cleanText(input.display_name || handle, LIMITS.displayName, "name");
  const password = String(input.password ?? "");
  if (password.length < 8 || password.length > 200) throw new HttpError(422, "weak_password", "A password is at least 8 characters.");
  const hash = await Bun.password.hash(password);
  try {
    const user = await sql.begin(async tx => {
      const [created] = await tx`insert into users (handle, email, display_name) values (${handle}, ${email}, ${displayName}) returning *`;
      await tx`insert into credentials (user_id, password_hash) values (${created.id}, ${hash})`;
      return created;
    });
    return json({ token: signToken(SECRET, Number(user.id)), user: userOut(user) }, 201);
  } catch (error: any) {
    // The database is what keeps handles unique.
    if (String(error?.errno ?? error?.code) === "23505" || /duplicate key|unique/i.test(String(error?.message))) throw new HttpError(409, "handle_taken", `@${handle} is taken.`);
    throw error;
  }
}

// ---------------------------------------------------------------- timelines

async function latestPage(viewer: number | null, cursor: number | null, limit: number) {
  const rows = await q(`${postSelect(viewer)} where p.reply_to is null ${cursor ? "and p.id < $2" : ""} order by p.id desc limit $1`, cursor ? [limit + 1, cursor] : [limit + 1]);
  return page(rows, limit);
}

const HOME_WHERE = `p.reply_to is null and p.user_id in (select followee_id from follows where follower_id = $1 union all select $1::bigint)`;

/** The home timeline: read from the Redis cache the worker maintains; Postgres when the cache is cold or runs out. */
async function homeTimeline(viewer: Viewer, cursor: number | null, limit: number) {
  const key = `tl:${viewer.id}`;
  let source: "cache" | "database" = "cache";
  try {
    if (!Number(await r("EXISTS", key))) {
      source = "database";
      const ids = await q(`select p.id from posts p where ${HOME_WHERE} order by p.id desc limit ${WARM}`, [viewer.id]);
      if (ids.length) {
        await r("ZADD", key, ...ids.flatMap(row => [String(row.id), String(row.id)]));
        await r("EXPIRE", key, 6 * 60 * 60);
      }
    }
    const cached = ((await r("ZREVRANGEBYSCORE", key, cursor ? `(${cursor}` : "+inf", "-inf", "LIMIT", 0, limit + 1)) as string[]).map(Number);
    const size = Number(await r("ZCARD", key));
    // A short page from a full cache means the reader went past what is cached.
    if (cached.length > limit || size < WARM) {
      const rows = await postsByIds(cached, viewer.id);
      return { ...page(rows, limit), source, cached: size };
    }
  } catch (error) {
    console.error(`timeline cache unavailable for user ${viewer.id}: ${error instanceof Error ? error.message : error}`);
  }
  const rows = await q(`${postSelect(viewer.id)} where ${HOME_WHERE} ${cursor ? "and p.id < $3" : ""} order by p.id desc limit $2`, cursor ? [viewer.id, limit + 1, cursor] : [viewer.id, limit + 1]);
  return { ...page(rows, limit), source: "database" as const, cached: 0 };
}

// ---------------------------------------------------------------- media

async function storeImage(file: unknown, folder: "posts" | "avatars", owner: number): Promise<string | null> {
  if (!(file instanceof Blob) || file.size === 0) return null;
  if (!bucket) throw new HttpError(503, "no_bucket", "Image storage is not configured in this environment.");
  if (file.size > LIMITS.upload) throw new HttpError(413, "image_too_large", `Images can be up to ${LIMITS.upload / 1024 / 1024} MB.`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const info = sniffImage(bytes);
  if (!info) throw new HttpError(415, "not_an_image", "That file is not a PNG, JPEG, GIF or WebP image.");
  if (info.width > 8000 || info.height > 8000) throw new HttpError(413, "image_too_large", "Images can be up to 8000 pixels on a side.");
  const key = `${folder}/${owner}/${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}.${info.ext}`;
  await bucket.write(key, bytes, { type: info.type });
  await r("HSET", `media:${key}`, "type", info.type, "bytes", bytes.length, "width", info.width, "height", info.height, "uploaded_by", owner);
  return key;
}

async function serveMedia(key: string, size: string | null): Promise<Response> {
  if (!bucket || !isMediaKey(key)) throw new HttpError(404, "not_found", "No such image.");
  const headers = { "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" };
  if (size === "thumb") {
    // The worker writes thumbnails beside the original when it can make one.
    try {
      const thumb = await bucket.file(`thumbs/${key}.png`).arrayBuffer();
      return new Response(thumb, { headers: { ...headers, "content-type": "image/png", "x-media-variant": "thumb" } });
    } catch {}
  }
  try {
    const bytes = await bucket.file(key).arrayBuffer();
    return new Response(bytes, { headers: { ...headers, "content-type": mediaType(key), "x-media-variant": "original", ...(size === "thumb" ? { "cache-control": "public, max-age=30" } : {}) } });
  } catch {
    throw new HttpError(404, "not_found", "No such image.");
  }
}

// ---------------------------------------------------------------- posts

async function createPost(request: Request, viewer: Viewer, replyTo: number | null) {
  await limitRate("post", viewer.id, 30);
  const input = await body(request);
  const image = input.image;
  const text = cleanText(input.body, LIMITS.post, "post", !(image instanceof Blob && image.size > 0));
  const parent = replyTo ?? (input.reply_to ? Number(input.reply_to) : null);
  if (parent !== null) {
    if (!Number.isInteger(parent)) throw new HttpError(422, "invalid_reply", "That is not a post to reply to.");
    const exists = await q(`select 1 from posts where id = $1`, [parent]);
    if (!exists.length) throw new HttpError(404, "not_found", "The post you are replying to is gone.");
  }
  const key = await storeImage(image, "posts", viewer.id);
  const [created] = await q(`insert into posts (user_id, body, reply_to, media_key) values ($1, $2, $3, $4) returning id`, [viewer.id, text, parent, key]);
  const id = Number(created.id);
  // The author sees their own post at once; followers get it from the worker.
  try {
    if (parent === null && Number(await r("EXISTS", `tl:${viewer.id}`))) await r("ZADD", `tl:${viewer.id}`, id, id);
    await r("LPUSH", QUEUE, JSON.stringify({ type: "post", id, user_id: viewer.id, reply_to: parent, media_key: key, tags: extractTags(text), at: Date.now() }));
    await r("INCR", "stats:posts:enqueued");
  } catch (error) {
    console.error(`post ${id} saved but not queued: ${error instanceof Error ? error.message : error}`);
  }
  const [row] = await q(`${postSelect(viewer.id)} where p.id = $1`, [id]);
  return json({ post: postOut(row) }, 201);
}

async function thread(id: number, viewer: number | null) {
  const [row] = await q(`${postSelect(viewer)} where p.id = $1`, [id]);
  if (!row) throw new HttpError(404, "not_found", "That post does not exist.");
  const chain = await q(
    `with recursive up as (
       select id, reply_to, 0 as depth from posts where id = $1
       union all
       select parent.id, parent.reply_to, up.depth + 1 from posts parent join up on parent.id = up.reply_to where up.depth < 12
     ) select id from up where depth > 0`,
    [id],
  );
  const ancestors = (await postsByIds(chain.map(entry => Number(entry.id)), viewer)).reverse();
  const replies = await q(`${postSelect(viewer)} where p.reply_to = $1 order by p.id asc limit 100`, [id]);
  return json({ post: postOut(row), ancestors: ancestors.map(postOut), replies: replies.map(postOut) });
}

async function like(postId: number, viewer: Viewer, on: boolean) {
  await limitRate("like", viewer.id, 120);
  const exists = await q(`select 1 from posts where id = $1`, [postId]);
  if (!exists.length) throw new HttpError(404, "not_found", "That post does not exist.");
  if (on) await q(`insert into likes (user_id, post_id) values ($1, $2) on conflict do nothing`, [viewer.id, postId]);
  else await q(`delete from likes where user_id = $1 and post_id = $2`, [viewer.id, postId]);
  const [count] = await q(`select count(*)::int as n from likes where post_id = $1`, [postId]);
  return json({ liked: on, like_count: Number(count.n) });
}

// ---------------------------------------------------------------- people

async function profile(handle: string, viewer: Viewer | null) {
  const user = await findUser(handle);
  if (!user) throw new HttpError(404, "not_found", `There is no @${handle}.`);
  const [counts] = await q(
    `select (select count(*) from posts where user_id = $1)::int as posts,
            (select count(*) from follows where followee_id = $1)::int as followers,
            (select count(*) from follows where follower_id = $1)::int as following,
            ${viewer ? `exists(select 1 from follows where follower_id = ${viewer.id} and followee_id = $1)` : "false"} as viewer_follows,
            ${viewer ? `exists(select 1 from follows where follower_id = $1 and followee_id = ${viewer.id})` : "false"} as follows_viewer`,
    [user.id],
  );
  return {
    ...userOut(user),
    posts: Number(counts.posts),
    followers: Number(counts.followers),
    following: Number(counts.following),
    viewer_follows: Boolean(counts.viewer_follows),
    follows_viewer: Boolean(counts.follows_viewer),
    is_viewer: viewer?.id === Number(user.id),
  };
}

async function follow(handle: string, viewer: Viewer, on: boolean) {
  await limitRate("follow", viewer.id, 60);
  const user = await findUser(handle);
  if (!user) throw new HttpError(404, "not_found", `There is no @${handle}.`);
  if (Number(user.id) === viewer.id) throw new HttpError(422, "self_follow", "You already hear everything you post.");
  if (on) await q(`insert into follows (follower_id, followee_id) values ($1, $2) on conflict do nothing`, [viewer.id, user.id]);
  else await q(`delete from follows where follower_id = $1 and followee_id = $2`, [viewer.id, user.id]);
  // The timeline is rebuilt from Postgres on the next read.
  await r("DEL", `tl:${viewer.id}`).catch(() => {});
  const [count] = await q(`select count(*)::int as n from follows where followee_id = $1`, [user.id]);
  return json({ following: on, followers: Number(count.n) });
}

async function people(handle: string, which: "followers" | "following", viewer: Viewer | null, cursor: number | null, limit: number) {
  const user = await findUser(handle);
  if (!user) throw new HttpError(404, "not_found", `There is no @${handle}.`);
  const [mine, theirs] = which === "followers" ? ["followee_id", "follower_id"] : ["follower_id", "followee_id"];
  const rows = await q(
    `select u.*, ${viewer ? `exists(select 1 from follows v where v.follower_id = ${viewer.id} and v.followee_id = u.id)` : "false"} as viewer_follows
     from follows f join users u on u.id = f.${theirs}
     where f.${mine} = $1 ${cursor ? "and u.id < $3" : ""} order by u.id desc limit $2`,
    cursor ? [user.id, limit + 1, cursor] : [user.id, limit + 1],
  );
  const users = rows.slice(0, limit).map(row => ({ ...userOut(row), viewer_follows: Boolean(row.viewer_follows) }));
  return json({ users, next_cursor: rows.length > limit ? String(users.at(-1)!.id) : null });
}

async function updateMe(request: Request, viewer: Viewer) {
  const input = await body(request);
  const displayName = cleanText(input.display_name, LIMITS.displayName, "name");
  const bio = cleanText(input.bio, LIMITS.bio, "bio", false);
  const key = await storeImage(input.avatar, "avatars", viewer.id);
  const [row] = await q(`update users set display_name = $2, bio = $3, avatar_key = coalesce($4, avatar_key) where id = $1 returning *`, [viewer.id, displayName, bio || null, key]);
  if (key) await r("LPUSH", QUEUE, JSON.stringify({ type: "avatar", user_id: viewer.id, media_key: key, at: Date.now() })).catch(() => {});
  return json({ user: userOut(row) });
}

async function search(term: string, viewer: Viewer | null) {
  const needle = term.trim().replace(/^@/, "").slice(0, 40);
  if (!needle) return json({ users: [] });
  const escaped = needle.replace(/[\\%_]/g, "\\$&");
  const rows = await q(
    `select u.*, (select count(*) from follows f where f.followee_id = u.id)::int as followers,
            ${viewer ? `exists(select 1 from follows v where v.follower_id = ${viewer.id} and v.followee_id = u.id)` : "false"} as viewer_follows
     from users u
     where u.handle ilike $1 || '%' or u.display_name ilike '%' || $1 || '%'
     order by (lower(u.handle) = lower($2)) desc, (u.handle ilike $1 || '%') desc, followers desc, u.id limit 20`,
    [escaped, needle],
  );
  return json({ users: rows.map(row => ({ ...userOut(row), followers: Number(row.followers), viewer_follows: Boolean(row.viewer_follows) })) });
}

async function suggestions(viewer: Viewer | null) {
  let top: number[];
  const cached = await r("GET", "suggest:top").catch(() => null);
  if (cached) top = JSON.parse(String(cached));
  else {
    const rows = await q(`select followee_id from follows group by followee_id order by count(*) desc, followee_id limit 40`);
    top = rows.map(row => Number(row.followee_id));
    await r("SET", "suggest:top", JSON.stringify(top), "EX", 300).catch(() => {});
  }
  if (!top.length) return json({ users: [] });
  const rows = await q(
    `select u.*, (select count(*) from follows f where f.followee_id = u.id)::int as followers from users u
     where u.id in (${top.join(",")}) ${viewer ? `and u.id <> ${viewer.id} and not exists(select 1 from follows v where v.follower_id = ${viewer.id} and v.followee_id = u.id)` : ""}
     order by followers desc, u.id limit 4`,
  );
  return json({ users: rows.map(row => ({ ...userOut(row), followers: Number(row.followers), viewer_follows: false })) });
}

// ---------------------------------------------------------------- tags

async function trending(count: number) {
  try {
    // RESP3 answers WITHSCORES as [member, score] pairs, RESP2 as one flat list.
    const flat = ((await r("ZREVRANGE", "trending:tags", 0, count - 1, "WITHSCORES")) as unknown[] | null)?.flat() as Array<string | number> | undefined;
    if (flat?.length) {
      const meta = ((await r("HGETALL", "trending:meta")) ?? {}) as Record<string, string> | string[];
      const info: Record<string, string> = Array.isArray(meta) ? Object.fromEntries(meta.flatMap((value, index) => (index % 2 ? [] : [[value, meta[index + 1]!]]))) : meta;
      const tags = [];
      for (let index = 0; index < flat.length; index += 2) tags.push({ tag: String(flat[index]), posts: Number(flat[index + 1]) });
      return json({ tags, source: "trending function", computed_at: info.computed_at ?? null, window_posts: Number(info.window_posts ?? 0), runs: Number(info.runs ?? 0) });
    }
  } catch {}
  // The function has not run yet (a fresh environment): count here, once per request.
  const rows = await q(`select body from (select id, body from posts order by id desc limit 5000) recent where body like '%#%'`);
  const counts = new Map<string, number>();
  for (const row of rows) for (const tag of extractTags(row.body)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  const tags = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, count).map(([tag, posts]) => ({ tag, posts }));
  return json({ tags, source: "api fallback", computed_at: null, window_posts: 5000, runs: 0 });
}

async function tagged(tag: string, viewer: number | null, cursor: number | null, limit: number) {
  if (!/^[\p{L}_][\p{L}\p{N}_]{0,39}$/u.test(tag)) throw new HttpError(404, "not_found", "That is not a tag.");
  const rows = await q(`${postSelect(viewer)} where p.body ~* $1 ${cursor ? "and p.id < $3" : ""} order by p.id desc limit $2`, cursor ? [`(^|[^[:alnum:]_&#])#${tag}($|[^[:alnum:]_])`, limit + 1, cursor] : [`(^|[^[:alnum:]_&#])#${tag}($|[^[:alnum:]_])`, limit + 1]);
  return json({ tag: tag.toLowerCase(), ...page(rows, limit) });
}

// ---------------------------------------------------------------- health and status

async function health() {
  const checks: Record<string, string> = {};
  await Promise.all([
    q("select 1").then(() => (checks.db = "ok"), error => (checks.db = `failed: ${error.message}`)),
    r("PING").then(() => (checks.cache = "ok"), error => (checks.cache = `failed: ${error.message}`)),
  ]);
  const ok = checks.db === "ok" && checks.cache === "ok";
  return json({ ok, ...checks, replica }, ok ? 200 : 503);
}

let statusCache: { at: number; body: Record<string, unknown> } | undefined;

/** What this API is and what it is talking to. Hosts and counts only, never a credential. */
async function status() {
  if (statusCache && Date.now() - statusCache.at < 3000) return json({ ...statusCache.body, replica });
  const probe = async <T>(run: () => Promise<T>): Promise<T | { ok: false; error: string }> => {
    try {
      return await run();
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  const [database, cache, storage] = await Promise.all([
    probe(async () => {
      const [row] = await q(`
        select (select count(*) from users)::int as users, (select count(*) from posts)::int as posts,
               (select count(*) from follows)::int as follows, (select count(*) from likes)::int as likes,
               (select coalesce(max(version), 0) from schema_migrations)::int as migration_version,
               (select name from schema_migrations order by version desc limit 1) as migration_name,
               (select max(id) from posts)::bigint as latest_post_id, (select max(created_at) from posts) as latest_post_at,
               (select system_identifier::text from pg_control_system()) as system_identifier,
               current_database() as name, split_part(version(), ' ', 2) as version, pg_postmaster_start_time() as started_at`);
      return {
        ok: true,
        host: hostOf(env.DATABASE_URL),
        name: row.name,
        version: row.version,
        // The same number on two databases means one is a copy of the other's disk.
        system_identifier: row.system_identifier,
        started_at: row.started_at,
        migration: { version: Number(row.migration_version), name: row.migration_name },
        counts: { users: Number(row.users), posts: Number(row.posts), follows: Number(row.follows), likes: Number(row.likes) },
        latest_post: { id: row.latest_post_id === null ? null : Number(row.latest_post_id), at: row.latest_post_at },
      };
    }),
    probe(async () => {
      const [queued, enqueued, processed, heartbeat, timelines] = await Promise.all([r("LLEN", QUEUE), r("GET", "stats:posts:enqueued"), r("GET", "worker:jobs:processed"), r("GET", "worker:heartbeat"), r("GET", "worker:timelines:written")]);
      return { ok: true, host: hostOf(env.REDIS_URL), queue: { name: QUEUE, waiting: Number(queued), enqueued: Number(enqueued ?? 0) }, worker: { heartbeat: heartbeat ? String(heartbeat) : null, jobs_processed: Number(processed ?? 0), timelines_written: Number(timelines ?? 0) } };
    }),
    probe(async () => {
      if (!bucket) return { ok: false, error: "no bucket configured" } as const;
      const listing = await bucket.list({ maxKeys: 1000 });
      return { ok: true, bucket: env.BUCKET_NAME!, host: hostOf(env.BUCKET_ENDPOINT), region: env.BUCKET_REGION || "auto", objects: listing.contents?.length ?? 0, truncated: Boolean(listing.isTruncated) };
    }),
  ]);
  const body = {
    app: "launchpad",
    service: env.RAILWAY_SERVICE_NAME ?? "api",
    project: env.RAILWAY_PROJECT_NAME ?? null,
    environment: env.RAILWAY_ENVIRONMENT_NAME ?? null,
    private_domain: env.RAILWAY_PRIVATE_DOMAIN ?? null,
    public_domain: env.RAILWAY_PUBLIC_DOMAIN ?? null,
    uptime_s: Math.round((Date.now() - started) / 1000),
    database,
    cache,
    storage,
  };
  statusCache = { at: Date.now(), body };
  return json({ ...body, replica });
}

// ---------------------------------------------------------------- routes

const int = (text: string | undefined) => {
  if (!text || !/^\d{1,15}$/.test(text)) throw new HttpError(404, "not_found", "Nothing lives at that address.");
  return Number(text);
};

async function route(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;
  const params = url.searchParams;
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (path === "/health") return health();
  if (path === "/") return json({ app: "launchpad", service: "api", docs: "GET /api/status" });
  if (method === "GET" && path.startsWith("/media/")) return serveMedia(decodeURIComponent(path.slice(7)), params.get("size"));
  if (method === "GET" && path === "/api/status") return status();
  if (method === "POST" && path === "/api/session") return signIn(request);
  if (method === "POST" && path === "/api/signup") return signUp(request);

  const viewer = await viewerOf(request);
  const limit = pageLimit(params.get("limit"));
  const cursor = pageCursor(params.get("cursor"));
  const parts = path.split("/").slice(2); // after /api
  const [a, b, c] = parts;

  if (path === "/api/me") {
    if (method === "GET") return json({ user: viewer ? await profile(viewer.handle, viewer) : null });
    if (method === "PUT" || method === "POST") return updateMe(request, need(viewer));
  }
  if (method === "GET" && path === "/api/timeline") {
    if (!viewer) return json({ ...(await latestPage(null, cursor, limit)), source: "database", cached: 0 });
    return json(await homeTimeline(viewer, cursor, limit));
  }
  if (method === "GET" && path === "/api/latest") return json({ ...(await latestPage(viewer?.id ?? null, cursor, limit)), source: "database" });
  if (method === "GET" && path === "/api/trending") return trending(Math.min(30, Math.max(1, Number(params.get("limit")) || 10)));
  if (method === "GET" && path === "/api/search") return search(params.get("q") ?? "", viewer);
  if (method === "GET" && path === "/api/suggestions") return suggestions(viewer);
  if (method === "GET" && a === "tags" && b && !c) return tagged(decodeURIComponent(b), viewer?.id ?? null, cursor, limit);

  if (a === "posts") {
    if (method === "POST" && !b) return createPost(request, need(viewer), null);
    if (method === "GET" && b && !c) return thread(int(b), viewer?.id ?? null);
    if (method === "POST" && b && c === "replies") return createPost(request, need(viewer), int(b));
    if (b && c === "like" && (method === "POST" || method === "DELETE")) return like(int(b), need(viewer), method === "POST");
  }
  if (a === "users" && b) {
    const handle = decodeURIComponent(b);
    if (method === "GET" && !c) return json({ user: await profile(handle, viewer) });
    if (method === "GET" && c === "posts") {
      const user = await findUser(handle);
      if (!user) throw new HttpError(404, "not_found", `There is no @${handle}.`);
      const withReplies = params.get("replies") === "1";
      const rows = await q(`${postSelect(viewer?.id ?? null)} where p.user_id = $1 ${withReplies ? "" : "and p.reply_to is null"} ${cursor ? "and p.id < $3" : ""} order by p.id desc limit $2`, cursor ? [user.id, limit + 1, cursor] : [user.id, limit + 1]);
      return json(page(rows, limit));
    }
    if (method === "GET" && (c === "followers" || c === "following")) return people(handle, c, viewer, cursor, limit);
    if (c === "follow" && (method === "POST" || method === "DELETE")) return follow(handle, need(viewer), method === "POST");
  }
  throw new HttpError(404, "not_found", "Nothing lives at that address.");
}

const server = Bun.serve({
  port: Number(env.PORT ?? 8080),
  hostname: "::",
  maxRequestBodySize: LIMITS.upload + 1024 * 1024,
  async fetch(request) {
    const began = performance.now();
    let response: Response;
    try {
      response = await route(request);
    } catch (error) {
      if (error instanceof HttpError) response = json({ error: { code: error.code, message: error.message } }, error.status);
      else {
        console.error(`${request.method} ${new URL(request.url).pathname} failed:`, error);
        response = json({ error: { code: "internal", message: "Something went wrong on our side." } }, 500);
      }
    }
    const path = new URL(request.url).pathname;
    if (path !== "/health") console.log(`${request.method} ${path} ${response.status} ${Math.round(performance.now() - began)}ms`);
    return response;
  },
});

process.on("SIGTERM", () => {
  server.stop();
  process.exit(0);
});
console.log(`api ${replica} listening on ${server.port}; db ${hostOf(env.DATABASE_URL)}, cache ${hostOf(env.REDIS_URL)}, bucket ${env.BUCKET_NAME ?? "none"}`);
