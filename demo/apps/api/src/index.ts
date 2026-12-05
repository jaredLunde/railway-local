import { RedisClient, S3Client, SQL } from "bun";
import { hostname } from "node:os";

// Every dependency arrives through a variable the IaC file wires up.
const env = process.env;
const sql = new SQL(env.DATABASE_URL!);
const redis = new RedisClient(env.REDIS_URL!);
const bucket = new S3Client({
  bucket: env.BUCKET_NAME!,
  endpoint: env.BUCKET_ENDPOINT!,
  accessKeyId: env.BUCKET_ACCESS_KEY_ID!,
  secretAccessKey: env.BUCKET_SECRET_ACCESS_KEY!,
  region: "auto",
});

const replica = hostname();
const cors = {
  "access-control-allow-origin": env.WEB_ORIGIN ?? "",
  "access-control-allow-headers": "content-type",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  vary: "origin",
};
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: cors });

// Each probe reports what it reached, or the error, so the page shows a
// broken wire instead of hiding it.
async function probe<T>(run: () => Promise<T>): Promise<{ ok: true; ms: number } & T | { ok: false; error: string }> {
  const started = performance.now();
  try {
    const result = await run();
    return { ok: true, ms: Math.round(performance.now() - started), ...result };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function status() {
  const [postgres, cache, storage, fnHello, worker, cron, migrations] = await Promise.all([
    probe(async () => {
      const [row] = await sql`select version() as version, (select count(*)::int from notes) as notes`;
      return { version: String(row.version).split(" ").slice(0, 2).join(" "), notes: row.notes as number };
    }),
    probe(async () => {
      const requests = await redis.incr("launchpad:status-requests");
      const queued = await redis.send("LLEN", ["jobs"]);
      return { requests, queued: Number(queued) };
    }),
    probe(async () => {
      const listing = await bucket.list({ prefix: "notes/" });
      return { bucket: env.BUCKET_NAME!, objects: listing.contents?.length ?? 0 };
    }),
    probe(async () => {
      const response = await fetch(env.HELLO_URL!, { signal: AbortSignal.timeout(3000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return { url: env.HELLO_URL!, reply: (await response.json()) as Record<string, unknown> };
    }),
    probe(async () => {
      const [row] = await sql`
        select count(*)::int as processed, max(processed_at) as last, max(processed_by) as by
        from notes where processed_at is not null
      `;
      return { processed: row.processed as number, last: row.last as Date | null, by: row.by as string | null };
    }),
    probe(async () => {
      const [row] = await sql`select count(*)::int as runs, max(at) as last from heartbeats`;
      return { runs: row.runs as number, last: row.last as Date | null };
    }),
    probe(async () => {
      const [row] = await sql`select count(*)::int as runs, max(ran_at) as last from migrations`;
      return { runs: row.runs as number, last: row.last as Date | null };
    }),
  ]);
  return {
    api: {
      replica,
      service: env.RAILWAY_SERVICE_NAME,
      environment: env.RAILWAY_ENVIRONMENT_NAME,
      project: env.RAILWAY_PROJECT_NAME,
      privateDomain: env.RAILWAY_PRIVATE_DOMAIN,
      publicDomain: env.RAILWAY_PUBLIC_DOMAIN,
      sessionSecretSet: Boolean(env.SESSION_SECRET),
      paymentsKeySet: Boolean(env.PAYMENTS_API_KEY),
    },
    postgres,
    redis: cache,
    bucket: storage,
    function: fnHello,
    worker,
    cron,
    migrations,
  };
}

async function createNote(request: Request) {
  const { text } = (await request.json()) as { text?: string };
  if (!text?.trim()) return json({ error: "text is required" }, 400);
  const [note] = await sql`
    insert into notes (text, created_by) values (${text.trim().slice(0, 280)}, ${replica})
    returning id, text, created_at
  `;
  const key = `notes/${note.id}.txt`;
  await bucket.write(key, note.text, { type: "text/plain" });
  await sql`update notes set object_key = ${key} where id = ${note.id}`;
  await redis.send("RPUSH", ["jobs", String(note.id)]);
  return json({ id: note.id, objectKey: key }, 201);
}

const server = Bun.serve({
  port: Number(env.PORT ?? 8080),
  hostname: "::",
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    try {
      if (pathname === "/health") {
        await sql`select 1`;
        return new Response("ok");
      }
      if (pathname === "/api/status") return json(await status());
      if (pathname === "/api/notes" && request.method === "POST") return createNote(request);
      if (pathname === "/api/notes") {
        const notes = await sql`
          select id, text, created_at, created_by, processed_at, processed_by, object_key
          from notes order by id desc limit 8
        `;
        return json({ notes, servedBy: replica });
      }
      return json({ error: "not found" }, 404);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  },
});

console.log(`api replica ${replica} listening on ${server.port}`);
