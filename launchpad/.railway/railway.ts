import { bucket, defineRailway, fn, postgres, preserve, project, redis, ref, service } from "railway/iac";

// Launchpad, a microblog. One file declares the whole project: three code
// services, two databases, a bucket and two functions. `railway config apply`
// creates it on Railway; `rlocal up --instance <name>` runs the same file here.
export default defineRailway(() => {
  const db = postgres("db"); // users, posts, follows, likes (on a volume)
  const cache = redis("cache"); // timeline cache, job queue, counters (on a volume)
  const media = bucket("media", { region: "sjc" }); // avatars and post images

  const data = {
    DATABASE_URL: db.env.DATABASE_URL,
    REDIS_URL: cache.env.REDIS_URL,
  };
  const storage = {
    BUCKET_NAME: ref(media, "BUCKET"),
    BUCKET_ENDPOINT: ref(media, "ENDPOINT"),
    BUCKET_REGION: ref(media, "REGION"),
    BUCKET_ACCESS_KEY_ID: ref(media, "ACCESS_KEY_ID"),
    BUCKET_SECRET_ACCESS_KEY: ref(media, "SECRET_ACCESS_KEY"),
  };

  // Link previews: one file, served over HTTP, public.
  const unfurl = fn("unfurl", {
    codeFile: "./functions/unfurl.ts",
    env: { REDIS_URL: cache.env.REDIS_URL },
  });

  // Recomputes trending tags every five minutes.
  const trending = fn("trending", {
    codeFile: "./functions/trending.ts",
    deploy: { cronSchedule: "*/5 * * * *", restartPolicyType: "NEVER" },
    env: { ...data },
  });

  const api = service("api", {
    root: "apps/api",
    start: "bun run src/index.ts",
    preDeploy: "bun run src/migrate.ts",
    healthcheck: "/health",
    replicas: { "us-west2": 2, "europe-west4": 1 },
    env: {
      ...data,
      ...storage,
      // The browser origin that may call this API directly.
      WEB_ORIGIN: "https://${{web.RAILWAY_PUBLIC_DOMAIN}}",
      // Signs session tokens; every replica shares it.
      SESSION_SECRET: { generator: "secret(32)" },
      // The password seeded accounts sign in with. Set in the dashboard,
      // never in git. Locally: .railway/local.env
      DEMO_PASSWORD: preserve(),
    },
  });

  const worker = service("worker", {
    root: "apps/worker",
    start: "python main.py",
    env: { ...data, ...storage },
  });

  const web = service("web", {
    root: "apps/web",
    start: "node server.js",
    healthcheck: "/health",
    env: {
      // Pages are rendered on the server, which calls the API over the private network.
      API_URL: "http://${{api.RAILWAY_PRIVATE_DOMAIN}}:${{api.PORT}}",
      // Shown in the footer, and where the API lives for anything outside.
      API_PUBLIC_URL: "https://${{api.RAILWAY_PUBLIC_DOMAIN}}",
      UNFURL_URL: "http://${{unfurl.RAILWAY_PRIVATE_DOMAIN}}:${{unfurl.PORT}}",
    },
  });

  return project("launchpad", {
    resources: [web, api, worker, unfurl, trending, db, cache, media],
  });
});
