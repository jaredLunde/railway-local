import type { EnvironmentFacts, ServiceFacts } from "../../src/environment.ts";

// A live environment as the API describes it, with the shape (not the
// values) of the production fixture on raildev: the demo project, deployed.
// Every secret is a sentinel a test can search any output for.

export const SECRETS = {
  postgres: "pgSENTINELaaaaaaaaaaaaaaaaaaaaaa01",
  redis: "rdSENTINELbbbbbbbbbbbbbbbbbbbbbb02",
  session: "ssSENTINELcccccccccccccccccccccc03",
  shared: "shSENTINELdddddddddddddddddddddd04",
  stripe: "sk_live_SENTINELeeeeeeeeeeeeeeee05",
  url: "urlSENTINELpassword06",
};

const DIGEST = (letter: string) => `sha256:${letter.repeat(64)}`;

export function service(name: string, overrides: Partial<ServiceFacts> = {}): ServiceFacts {
  return {
    id: `id-${name}`,
    name,
    config: {},
    instance: { builder: "RAILPACK", restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 10 },
    serviceDomains: [],
    customDomains: [],
    tcpProxies: [],
    rendered: {},
    sealed: [],
    ...overrides,
  };
}

export interface FactOptions {
  /** How api gets its code: an image with the code packed in (the fixture), a GitHub repository, or `railway up`. */
  api?: "image" | "github" | "up";
  /** The image api's running deployment names. */
  apiImage?: string;
  apiDigest?: string | null;
  postgresPassword?: string;
  redisPassword?: string;
}

export function facts(options: FactOptions = {}): EnvironmentFacts {
  const pg = options.postgresPassword ?? SECRETS.postgres;
  const rd = options.redisPassword ?? SECRETS.redis;
  const how = options.api ?? "image";
  const apiImage = options.apiImage ?? (how === "image" ? "oven/bun:1.4" : "registry.railway.internal/4e445fcc:2c3020d5");
  const multiRegionConfig = { "us-west1": { numReplicas: 1 } };
  return {
    version: 1,
    fetchedAt: "2026-12-04T22:00:00.000Z",
    endpoint: "test",
    project: { id: "66436068-b2c0-4411-8be8-3af7be28991d", name: "launchpad-prod" },
    environment: { id: "13840efe-6535-4262-b40c-5de86683560d", name: "production" },
    services: [
      service("api", {
        config: {
          source: how === "image" ? { image: "oven/bun:1.4" } : how === "github" ? { repo: "acme/launchpad", rootDirectory: "apps/api" } : { rootDirectory: "apps/api" },
          networking: { serviceDomains: { "api-production.up.railway.app": { port: 8080 } } },
          variables: {
            DATABASE_URL: { value: "${{db.DATABASE_URL}}" },
            REDIS_URL: { value: "${{cache.REDIS_URL}}" },
            SESSION_SECRET: { value: SECRETS.session, generator: "secret(32)" },
            WEB_ORIGIN: { value: "https://${{web.RAILWAY_PUBLIC_DOMAIN}}" },
            HELLO_URL: { value: "http://${{hello.RAILWAY_PRIVATE_DOMAIN}}:${{hello.PORT}}" },
            // Written out by hand in the dashboard rather than referenced.
            WEB_CALLBACK: { value: "https://web-production.up.railway.app/callback" },
            REPLICA_DSN: { value: `postgresql://reader:${SECRETS.url}@db-proxy.example.net:5432/railway` },
            DB_VIA_PROXY: { value: "postgresql://postgres@proxy.rlwy.net:14000/railway" },
            STRIPE: { value: SECRETS.stripe },
            TEAM_TOKEN: { value: "${{shared.TEAM_TOKEN}}" },
            LOG_LEVEL: { value: "info" },
            BUCKET_NAME: { value: "${{uploads.BUCKET}}" },
            BUCKET_SECRET_ACCESS_KEY: { value: "${{uploads.SECRET_ACCESS_KEY}}" },
            PAYMENTS_API_KEY: {},
          },
          deploy: {
            startCommand: how === "image" ? "sh -c 'echo PACKED | base64 -d | tar xz && bun run src/index.ts'" : "bun run src/index.ts",
            preDeployCommand: [how === "image" ? "sh -c 'echo PACKED | base64 -d | tar xz && bun run src/migrate.ts'" : "bun run src/migrate.ts"],
            healthcheckPath: "/health",
            healthcheckTimeout: 45,
            multiRegionConfig: { "us-west2": { numReplicas: 2 }, "europe-west4": { numReplicas: 1 } },
          },
        },
        instance: { builder: "RAILPACK", restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 10, source: how === "image" ? { image: "oven/bun:1.4" } : how === "github" ? { repo: "acme/launchpad" } : null },
        ...(how === "github" ? { branch: "main" } : {}),
        deployed: { id: "dep-api", status: "SUCCESS", image: apiImage, ...(options.apiDigest === null ? {} : { imageDigest: options.apiDigest ?? DIGEST("a") }) },
        serviceDomains: [{ domain: "api-production.up.railway.app", targetPort: 8080 }],
        sealed: ["PAYMENTS_API_KEY"],
        rendered: { DATABASE_URL: `postgresql://postgres:${pg}@db.railway.internal:5432/railway`, SESSION_SECRET: SECRETS.session },
      }),
      service("web", {
        config: {
          source: { image: "node:24-slim" },
          networking: { serviceDomains: { "web-production.up.railway.app": { port: 8080 } }, customDomains: { "www.example.com": { port: 8080 } } },
          variables: { API_URL: { value: "https://${{api.RAILWAY_PUBLIC_DOMAIN}}" } },
          deploy: { startCommand: "node server.js", healthcheckPath: "/health", multiRegionConfig },
        },
        deployed: { id: "dep-web", status: "SUCCESS", image: "node:24-slim", imageDigest: DIGEST("b") },
        serviceDomains: [{ domain: "web-production.up.railway.app", targetPort: 8080 }],
        customDomains: [{ domain: "www.example.com", targetPort: 8080 }],
      }),
      service("worker", {
        config: {
          source: { image: "python:3.13-slim" },
          variables: { DATABASE_URL: { value: "${{db.DATABASE_URL}}" }, REDIS_URL: { value: "${{cache.REDIS_URL}}" } },
          deploy: { startCommand: "python main.py", multiRegionConfig },
          volumeMounts: { "vol-worker": { mountPath: "/data" } },
        },
        deployed: { id: "dep-worker", status: "SUCCESS", image: "python:3.13-slim", imageDigest: DIGEST("c") },
      }),
      service("hello", {
        config: { source: { image: "ghcr.io/railwayapp/function-bun:1.4.0" }, deploy: { startCommand: "./run.sh Ly8gaGVsbG8=", multiRegionConfig } },
        deployed: { id: "dep-hello", status: "SUCCESS", image: "ghcr.io/railwayapp/function-bun:1.4.0", imageDigest: DIGEST("d") },
      }),
      service("heartbeat", {
        config: {
          source: { image: "ghcr.io/railwayapp/function-bun:1.4.0" },
          variables: { DATABASE_URL: { value: "${{db.DATABASE_URL}}" } },
          deploy: { startCommand: "./run.sh Ly8gaGVhcnRiZWF0", cronSchedule: "*/5 * * * *", restartPolicyType: "NEVER", multiRegionConfig },
        },
        instance: { builder: "RAILPACK", restartPolicyType: "NEVER", restartPolicyMaxRetries: 10 },
        deployed: { id: "dep-heartbeat", status: "SUCCESS", image: "ghcr.io/railwayapp/function-bun:1.4.0", imageDigest: DIGEST("d") },
      }),
      service("db", {
        config: {
          source: { image: "ghcr.io/railwayapp-templates/postgres-ssl:18" },
          networking: { tcpProxies: { "5432": {} } },
          variables: {
            POSTGRES_USER: { value: "postgres" },
            POSTGRES_DB: { value: "railway" },
            POSTGRES_PASSWORD: { value: pg, generator: '${{ secret(32, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ") }}' },
            PGDATA: { value: "/var/lib/postgresql/data/pgdata" },
            PGHOST: { value: "${{RAILWAY_PRIVATE_DOMAIN}}" },
            PGPORT: { value: "5432" },
            PGUSER: { value: "${{POSTGRES_USER}}" },
            PGDATABASE: { value: "${{POSTGRES_DB}}" },
            PGPASSWORD: { value: "${{POSTGRES_PASSWORD}}" },
            SSL_CERT_DAYS: { value: "820" },
            DATABASE_URL: { value: "postgresql://${{PGUSER}}:${{POSTGRES_PASSWORD}}@${{RAILWAY_PRIVATE_DOMAIN}}:5432/${{PGDATABASE}}" },
          },
          deploy: { multiRegionConfig },
          volumeMounts: { "vol-db": { mountPath: "/var/lib/postgresql/data" } },
        },
        deployed: { id: "dep-db", status: "SUCCESS", image: "ghcr.io/railwayapp-templates/postgres-ssl:18", imageDigest: DIGEST("e") },
        tcpProxies: [{ domain: "proxy.rlwy.net", proxyPort: 14000, applicationPort: 5432 }],
        rendered: {
          POSTGRES_USER: "postgres",
          POSTGRES_DB: "railway",
          POSTGRES_PASSWORD: pg,
          PGDATA: "/var/lib/postgresql/data/pgdata",
          PGUSER: "postgres",
          PGPASSWORD: pg,
          DATABASE_URL: `postgresql://postgres:${pg}@db.railway.internal:5432/railway`,
          RAILWAY_PRIVATE_DOMAIN: "db.railway.internal",
        },
      }),
      service("cache", {
        config: {
          source: { image: "redis:8.2" },
          variables: {
            REDISHOST: { value: "${{RAILWAY_PRIVATE_DOMAIN}}" },
            REDISPORT: { value: "6379" },
            REDISUSER: { value: "default" },
            REDIS_PASSWORD: { value: rd, generator: '${{ secret(32, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ") }}' },
            REDISPASSWORD: { value: "${{REDIS_PASSWORD}}" },
            REDIS_URL: { value: "redis://${{REDISUSER}}:${{REDIS_PASSWORD}}@${{REDISHOST}}:${{REDISPORT}}" },
          },
          deploy: { startCommand: '/bin/sh -c "exec docker-entrypoint.sh redis-server --requirepass $REDIS_PASSWORD --save 60 1 --dir $RAILWAY_VOLUME_MOUNT_PATH"', multiRegionConfig },
          volumeMounts: { "vol-cache": { mountPath: "/data" } },
        },
        deployed: { id: "dep-cache", status: "SUCCESS", image: "redis:8.2", imageDigest: DIGEST("f") },
        rendered: { REDIS_PASSWORD: rd, REDISUSER: "default", REDIS_URL: `redis://default:${rd}@cache.railway.internal:6379` },
      }),
    ],
    volumes: [
      { id: "vol-db", name: "db-volume", instanceId: "vi-db", externalId: "rbsv_db", mountPath: "/var/lib/postgresql/data", serviceId: "id-db", sizeMB: 6000, region: "us-west1", state: "READY" },
      { id: "vol-cache", name: "cache-volume", instanceId: "vi-cache", externalId: "rbsv_cache", mountPath: "/data", serviceId: "id-cache", sizeMB: 6000, region: "us-west1", state: "READY" },
      { id: "vol-worker", name: "worker-journal", instanceId: "vi-worker", externalId: "rbsv_worker", mountPath: "/data", serviceId: "id-worker", sizeMB: 6000, region: "us-west1", state: "READY" },
    ],
    buckets: [{ id: "bucket-uploads", name: "uploads", region: "sjc" }],
    sharedVariables: { TEAM_TOKEN: { value: SECRETS.shared }, REGION_LABEL: { value: "west" } },
  };
}
