import { bucket, defineRailway, fn, postgres, preserve, project, redis, ref, service, volume } from "railway/iac";

// One file, eight resources. `railway config apply` creates this project on
// Railway; `rlocal up` runs the same file on this machine.
export default defineRailway(() => {
  const db = postgres("db");
  const cache = redis("cache");
  const uploads = bucket("uploads", { region: "sjc" });

  // A Railway Function: one file, served over HTTP.
  const hello = fn("hello", { codeFile: "./functions/hello.ts" });

  const api = service("api", {
    root: "apps/api",
    start: "bun run src/index.ts",
    preDeploy: "bun run src/migrate.ts",
    healthcheck: "/health",
    replicas: { "us-west2": 2, "europe-west4": 1 },
    env: {
      DATABASE_URL: db.env.DATABASE_URL,
      REDIS_URL: cache.env.REDIS_URL,
      BUCKET_NAME: ref(uploads, "BUCKET"),
      BUCKET_ENDPOINT: ref(uploads, "ENDPOINT"),
      BUCKET_ACCESS_KEY_ID: ref(uploads, "ACCESS_KEY_ID"),
      BUCKET_SECRET_ACCESS_KEY: ref(uploads, "SECRET_ACCESS_KEY"),
      // The browser origin allowed to call this API.
      WEB_ORIGIN: "https://${{web.RAILWAY_PUBLIC_DOMAIN}}",
      // Service-to-service over the private network.
      HELLO_URL: "http://${{hello.RAILWAY_PRIVATE_DOMAIN}}:${{hello.PORT}}",
      SESSION_SECRET: { generator: "secret(32)" },
      // Set in the dashboard, never in git. Locally: .railway/local.env
      PAYMENTS_API_KEY: preserve(),
    },
  });

  const worker = service("worker", {
    root: "apps/worker",
    start: "python main.py",
    volumeMounts: { "/data": volume("worker-journal") },
    env: {
      DATABASE_URL: db.env.DATABASE_URL,
      REDIS_URL: cache.env.REDIS_URL,
    },
  });

  const web = service("web", {
    root: "apps/web",
    start: "node server.js",
    healthcheck: "/health",
    env: {
      API_URL: "https://${{api.RAILWAY_PUBLIC_DOMAIN}}",
    },
  });

  // A function on a schedule: Railway starts it every five minutes.
  const heartbeat = fn("heartbeat", {
    codeFile: "./functions/heartbeat.ts",
    deploy: { cronSchedule: "*/5 * * * *", restartPolicyType: "NEVER" },
    env: { DATABASE_URL: db.env.DATABASE_URL },
  });

  return project("launchpad", {
    resources: [web, api, worker, hello, heartbeat, db, cache, uploads],
  });
});
