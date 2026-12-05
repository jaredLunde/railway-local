// What Railway adds to a database service that the IaC file does not spell
// out: its variables, its port and how to tell it is ready.
//
// The Postgres block is the CLI's own (cli/src/iac/compiler.rs,
// `database_to_environment_config`). The CLI compiles the other engines to an
// image and a mount only, and Railway fills their variables in from the
// database templates, so those three blocks mirror the templates' variable
// names rather than a file in this workspace.

export interface VariableRecipe {
  value?: string;
  generator?: string;
}

export interface DatabaseRecipe {
  port: number;
  variables: Record<string, VariableRecipe>;
  /** Shell run inside the container; exit 0 means ready. */
  healthcheck: string;
  /** Container user, when the image's default cannot write a fresh volume. */
  user?: string;
}

const LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

export const DATABASE_RECIPES: Record<string, DatabaseRecipe> = {
  postgres: {
    port: 5432,
    variables: {
      PGDATA: { value: "/var/lib/postgresql/data/pgdata" },
      PGHOST: { value: "${{RAILWAY_PRIVATE_DOMAIN}}" },
      PGPORT: { value: "5432" },
      PGUSER: { value: "${{POSTGRES_USER}}" },
      PGDATABASE: { value: "${{POSTGRES_DB}}" },
      PGPASSWORD: { value: "${{POSTGRES_PASSWORD}}" },
      POSTGRES_DB: { value: "railway" },
      DATABASE_URL: { value: "postgresql://${{PGUSER}}:${{POSTGRES_PASSWORD}}@${{RAILWAY_PRIVATE_DOMAIN}}:5432/${{PGDATABASE}}" },
      POSTGRES_USER: { value: "postgres" },
      SSL_CERT_DAYS: { value: "820" },
      POSTGRES_PASSWORD: { generator: `secret(32, "${LETTERS}")` },
      DATABASE_PUBLIC_URL: {
        value: "postgresql://${{PGUSER}}:${{POSTGRES_PASSWORD}}@${{RAILWAY_TCP_PROXY_DOMAIN}}:${{RAILWAY_TCP_PROXY_PORT}}/${{PGDATABASE}}",
      },
    },
    healthcheck: 'pg_isready -q -h 127.0.0.1 -p 5432 -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
  },
  redis: {
    port: 6379,
    variables: {
      REDISHOST: { value: "${{RAILWAY_PRIVATE_DOMAIN}}" },
      REDISPORT: { value: "6379" },
      REDISUSER: { value: "default" },
      REDIS_PASSWORD: { generator: `secret(32, "${LETTERS}")` },
      REDISPASSWORD: { value: "${{REDIS_PASSWORD}}" },
      REDIS_URL: { value: "redis://${{REDISUSER}}:${{REDIS_PASSWORD}}@${{REDISHOST}}:${{REDISPORT}}" },
      REDIS_PUBLIC_URL: { value: "redis://default:${{REDIS_PASSWORD}}@${{RAILWAY_TCP_PROXY_DOMAIN}}:${{RAILWAY_TCP_PROXY_PORT}}" },
    },
    healthcheck: 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning ping | grep -q PONG',
    // railwayapp/redis is a Bitnami image that runs as uid 1001; a fresh named
    // volume belongs to root.
    user: "0:0",
  },
  mysql: {
    port: 3306,
    variables: {
      MYSQLHOST: { value: "${{RAILWAY_PRIVATE_DOMAIN}}" },
      MYSQLPORT: { value: "3306" },
      MYSQLUSER: { value: "root" },
      MYSQL_ROOT_PASSWORD: { generator: `secret(32, "${LETTERS}")` },
      MYSQLPASSWORD: { value: "${{MYSQL_ROOT_PASSWORD}}" },
      MYSQL_DATABASE: { value: "railway" },
      MYSQLDATABASE: { value: "${{MYSQL_DATABASE}}" },
      MYSQL_URL: { value: "mysql://${{MYSQLUSER}}:${{MYSQL_ROOT_PASSWORD}}@${{RAILWAY_PRIVATE_DOMAIN}}:3306/${{MYSQL_DATABASE}}" },
      MYSQL_PUBLIC_URL: {
        value: "mysql://${{MYSQLUSER}}:${{MYSQL_ROOT_PASSWORD}}@${{RAILWAY_TCP_PROXY_DOMAIN}}:${{RAILWAY_TCP_PROXY_PORT}}/${{MYSQL_DATABASE}}",
      },
    },
    healthcheck: 'mysqladmin ping -h 127.0.0.1 -uroot -p"$MYSQL_ROOT_PASSWORD" --silent',
  },
  mongo: {
    port: 27017,
    variables: {
      MONGOHOST: { value: "${{RAILWAY_PRIVATE_DOMAIN}}" },
      MONGOPORT: { value: "27017" },
      MONGO_INITDB_ROOT_USERNAME: { value: "mongo" },
      MONGO_INITDB_ROOT_PASSWORD: { generator: `secret(32, "${LETTERS}")` },
      MONGOUSER: { value: "${{MONGO_INITDB_ROOT_USERNAME}}" },
      MONGOPASSWORD: { value: "${{MONGO_INITDB_ROOT_PASSWORD}}" },
      MONGO_URL: { value: "mongodb://${{MONGO_INITDB_ROOT_USERNAME}}:${{MONGO_INITDB_ROOT_PASSWORD}}@${{RAILWAY_PRIVATE_DOMAIN}}:27017" },
      MONGO_PUBLIC_URL: {
        value: "mongodb://${{MONGO_INITDB_ROOT_USERNAME}}:${{MONGO_INITDB_ROOT_PASSWORD}}@${{RAILWAY_TCP_PROXY_DOMAIN}}:${{RAILWAY_TCP_PROXY_PORT}}",
      },
    },
    healthcheck: "mongosh --quiet --eval \"db.adminCommand('ping').ok\" | grep -q 1",
  },
};

// A Railway healthcheck is an HTTP GET from outside the container. Compose
// probes from inside, where the image may have no HTTP client, so this tries
// whatever the image ships, down to bash's /dev/tcp.
export function httpHealthcheck(path: string): string {
  const safe = path.startsWith("/") ? path : `/${path}`;
  return [
    `u="http://127.0.0.1:\${PORT}${safe}"`,
    `if command -v curl >/dev/null 2>&1; then curl -fsS -o /dev/null "$u"`,
    `elif command -v wget >/dev/null 2>&1; then wget -q -O /dev/null "$u"`,
    `elif command -v bun >/dev/null 2>&1; then bun -e 'const r=await fetch(process.argv[1]);process.exit(r.ok?0:1)' "$u"`,
    `elif command -v node >/dev/null 2>&1; then node -e 'fetch(process.argv[1]).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' "$u"`,
    `elif command -v python3 >/dev/null 2>&1; then python3 -c 'import sys,urllib.request;urllib.request.urlopen(sys.argv[1],timeout=4)' "$u"`,
    `elif command -v bash >/dev/null 2>&1; then bash -c 'exec 3<>/dev/tcp/127.0.0.1/'"$PORT"' && printf "GET ${safe} HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n" >&3 && head -n1 <&3 | grep -q " 2[0-9][0-9]"'`,
    `else exit 0; fi`,
  ].join("\n");
}
