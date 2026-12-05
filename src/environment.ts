import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { DeployConfig, ProjectDefinition, Resource, VariableValue } from "./graph.ts";
import type { DeployedImage, Note } from "./plan.ts";
import { DATABASE_RECIPES } from "./recipes.ts";

// A live Railway environment as the planner's input.
//
// `rlocal --from-environment <project>/<environment>` reads what the
// environment really runs through the API and turns it into the same
// `ProjectDefinition` an IaC file evaluates to, so slices, compose, check,
// the state feed and the MCP server work on it unchanged.
//
// Three steps, kept apart so each can be tested alone:
//
//   fetchEnvironment   API -> EnvironmentFacts   (the only part that needs a network)
//   toProject          EnvironmentFacts -> graph (pure)
//   differences        file graph vs live graph  (pure)
//
// EnvironmentFacts is also the snapshot format. It holds the environment's
// variables, secrets included, because services cannot run without them. It
// is written only into the state directory, mode 0600, next to the secrets
// rlocal generates itself, and nothing in this file prints a value.

export interface EnvironmentRef {
  /** Looked up from the environment when absent. */
  project?: string;
  environment: string;
}

export interface DeploymentFacts {
  id: string;
  status: string;
  image?: string;
  imageDigest?: string;
}

export interface ServiceFacts {
  id: string;
  name: string;
  /** This service's entry in the environment config: source, build, deploy, networking, variables as written (templates intact), volume mounts by volume id. */
  config: ServiceConfig;
  /** Settings as the service instance reports them: the effective values, defaults filled in. */
  instance: {
    builder?: string | null;
    rootDirectory?: string | null;
    dockerfilePath?: string | null;
    buildCommand?: string | null;
    startCommand?: string | null;
    preDeployCommand?: unknown;
    healthcheckPath?: string | null;
    healthcheckTimeout?: number | null;
    cronSchedule?: string | null;
    restartPolicyType?: string | null;
    restartPolicyMaxRetries?: number | null;
    numReplicas?: number | null;
    region?: string | null;
    sleepApplication?: boolean | null;
    source?: { image?: string | null; repo?: string | null } | null;
  };
  /** Branch its deployment trigger follows, for a repository source. */
  branch?: string;
  /** The latest deployment that succeeded and is still what runs. */
  deployed?: DeploymentFacts;
  /** The latest deployment of any status, when it is not the one above. */
  latest?: DeploymentFacts;
  serviceDomains: Array<{ domain: string; targetPort?: number | null }>;
  customDomains: Array<{ domain: string; targetPort?: number | null }>;
  tcpProxies: Array<{ domain: string; proxyPort: number; applicationPort: number }>;
  /** Variables as the service receives them: every reference resolved. Secrets. */
  rendered: Record<string, string>;
  /** Names whose values the API does not return. */
  sealed: string[];
}

export interface ServiceConfig {
  source?: { image?: string | null; repo?: string | null; branch?: string | null; rootDirectory?: string | null } | null;
  build?: { builder?: string | null; buildCommand?: string | null; dockerfilePath?: string | null } | null;
  deploy?: (DeployConfig & { preDeployCommand?: string[] | string | null }) | null;
  networking?: {
    serviceDomains?: Record<string, { port?: number | null } | null> | null;
    customDomains?: Record<string, { port?: number | null } | null> | null;
    tcpProxies?: Record<string, unknown> | null;
  } | null;
  variables?: Record<string, ConfigVariable | string | null> | null;
  volumeMounts?: Record<string, { mountPath?: string | null } | null> | null;
}

interface ConfigVariable {
  value?: string | null;
  generator?: string | null;
  defaultValue?: string | null;
}

export interface EnvironmentFacts {
  version: 1;
  fetchedAt: string;
  /** Which API answered: a label, never a credential. */
  endpoint: string;
  project: { id: string; name: string };
  environment: { id: string; name: string };
  services: ServiceFacts[];
  volumes: Array<{ id: string; name: string; instanceId?: string; externalId?: string | null; mountPath: string; serviceId?: string | null; sizeMB?: number | null; region?: string | null; state?: string | null }>;
  buckets: Array<{ id: string; name: string; region?: string | null }>;
  /** Shared variables as written. Secrets. */
  sharedVariables: Record<string, ConfigVariable | string | null>;
}

export function parseRef(text: string): EnvironmentRef {
  const parts = text.trim().split("/").filter(Boolean);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (parts.length === 1 && uuid.test(parts[0]!)) return { environment: parts[0]! };
  if (parts.length === 2 && uuid.test(parts[0]!) && uuid.test(parts[1]!)) return { project: parts[0]!, environment: parts[1]! };
  throw new Error(`--from-environment takes <projectId>/<environmentId>, an environment id, or the path of a snapshot file; got "${text}".`);
}

/** True when `--from-environment` was given a snapshot file rather than ids. */
export function isSnapshotPath(text: string, cwd: string): boolean {
  if (!/[./]/.test(text) || /^[0-9a-f-]{36}(\/[0-9a-f-]{36})?$/i.test(text.trim())) return false;
  const file = isAbsolute(text) ? text : resolve(cwd, text);
  return existsSync(file) && statSync(file).isFile();
}

export function readSnapshot(file: string): EnvironmentFacts {
  let parsed: Partial<EnvironmentFacts>;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<EnvironmentFacts>;
  } catch (error) {
    throw new Error(`${file} is not an environment snapshot: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed.version !== 1 || !parsed.project?.id || !parsed.environment?.id || !Array.isArray(parsed.services)) {
    throw new Error(`${file} is not an environment snapshot (expected version 1 with project, environment and services).`);
  }
  return {
    version: 1,
    fetchedAt: parsed.fetchedAt ?? new Date(0).toISOString(),
    endpoint: parsed.endpoint ?? "snapshot",
    project: parsed.project as EnvironmentFacts["project"],
    environment: parsed.environment as EnvironmentFacts["environment"],
    services: parsed.services.map(service => ({
      ...service,
      config: service.config ?? {},
      instance: service.instance ?? {},
      serviceDomains: service.serviceDomains ?? [],
      customDomains: service.customDomains ?? [],
      tcpProxies: service.tcpProxies ?? [],
      rendered: service.rendered ?? {},
      sealed: service.sealed ?? [],
    })),
    volumes: parsed.volumes ?? [],
    buckets: parsed.buckets ?? [],
    sharedVariables: parsed.sharedVariables ?? {},
  };
}

// ---- fetch -----------------------------------------------------------------

export type Gql = <T>(query: string, variables?: Record<string, unknown>) => Promise<T>;

export type ApiTarget = "railway" | "raildev";

/** The API client for a target. The token stays inside it. */
export async function clientFor(target: ApiTarget): Promise<{ gql: Gql; endpoint: string }> {
  if (target === "raildev") {
    const { raildevGql, mintToken } = await import("./raildev.ts");
    await mintToken();
    return { gql: (query, variables) => raildevGql(query, variables ?? {}, 60_000), endpoint: "raildev" };
  }
  const token = process.env.RAILWAY_API_TOKEN?.trim();
  if (!token) throw new Error("--from-environment needs RAILWAY_API_TOKEN (an account or workspace token) to read the environment. For Railway's local development environment, add --target raildev.");
  const endpoint = process.env.RLOCAL_RAILWAY_GQL ?? "https://backboard.railway.com/graphql/v2";
  const gql: Gql = async <T>(query: string, variables: Record<string, unknown> = {}) => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(60_000),
    });
    const body = (await response.json()) as { data?: T; errors?: Array<{ message?: string }> };
    if (!response.ok || body.errors?.length || !body.data) throw new Error(`Railway GraphQL (${response.status}): ${body.errors?.map(error => error.message).join("; ") ?? "no data"}`);
    return body.data;
  };
  return { gql, endpoint: new URL(endpoint).host };
}

const DEPLOYMENT = "id status meta";
const ENVIRONMENT_QUERY = `query($id: String!) {
  environment(id: $id) {
    id name projectId
    config(decryptVariables: true)
    serviceInstances {
      edges { node {
        serviceId serviceName builder rootDirectory dockerfilePath buildCommand startCommand preDeployCommand
        healthcheckPath healthcheckTimeout cronSchedule restartPolicyType restartPolicyMaxRetries numReplicas region sleepApplication
        source { image repo }
        latestDeployment { ${DEPLOYMENT} }
        activeDeployments { ${DEPLOYMENT} }
        domains { serviceDomains { domain targetPort } customDomains { domain targetPort } }
      } }
    }
    volumeInstances { edges { node { id externalId mountPath state serviceId sizeMB region volume { id name } } } }
    bucketInstances { edges { node { region bucket { id name } } } }
    deploymentTriggers { edges { node { serviceId branch repository } } }
    variables { edges { node { name serviceId isSealed } } }
  }
}`;

interface DeploymentNode {
  id: string;
  status: string;
  meta?: { image?: string; imageDigest?: string } | null;
}

interface EnvironmentAnswer {
  environment: {
    id: string;
    name: string;
    projectId: string;
    config: { services?: Record<string, ServiceConfig>; sharedVariables?: Record<string, ConfigVariable | string | null>; volumes?: Record<string, { sizeMB?: number | null; region?: string | null }> };
    serviceInstances: {
      edges: Array<{
        node: ServiceFacts["instance"] & {
          serviceId: string;
          serviceName: string;
          latestDeployment?: DeploymentNode | null;
          activeDeployments?: DeploymentNode[] | null;
          domains?: { serviceDomains?: ServiceFacts["serviceDomains"]; customDomains?: ServiceFacts["customDomains"] } | null;
        };
      }>;
    };
    volumeInstances: { edges: Array<{ node: { id: string; externalId?: string | null; mountPath: string; state?: string | null; serviceId?: string | null; sizeMB?: number | null; region?: string | null; volume: { id: string; name: string } } }> };
    bucketInstances: { edges: Array<{ node: { region?: string | null; bucket: { id: string; name: string } } }> };
    deploymentTriggers: { edges: Array<{ node: { serviceId?: string | null; branch: string; repository: string } }> };
    variables: { edges: Array<{ node: { name: string; serviceId?: string | null; isSealed: boolean } }> };
  };
}

const deploymentFacts = (node: DeploymentNode): DeploymentFacts => ({
  id: node.id,
  status: node.status,
  ...(node.meta?.image ? { image: node.meta.image } : {}),
  ...(node.meta?.imageDigest ? { imageDigest: node.meta.imageDigest } : {}),
});

/** The second answer of a read: the project's name, and per service (by its index) `v<i>` its rendered variables and `t<i>` its TCP proxies. */
type Details = { project: { name: string } } & Record<string, unknown>;

/** Reads one environment. Read-only: every operation is a query. Two requests, plus one per service that has no active successful deployment. */
export async function fetchEnvironment(ref: EnvironmentRef, gql: Gql, endpoint: string): Promise<EnvironmentFacts> {
  const { environment } = await gql<EnvironmentAnswer>(ENVIRONMENT_QUERY, { id: ref.environment });
  if (ref.project && environment.projectId !== ref.project) {
    throw new Error(`Environment ${ref.environment} belongs to project ${environment.projectId}, not ${ref.project}.`);
  }
  const projectId = environment.projectId;

  const sealed = new Map<string, string[]>();
  for (const { node } of environment.variables.edges) {
    if (node.isSealed) sealed.set(node.serviceId ?? "", [...(sealed.get(node.serviceId ?? "") ?? []), node.name]);
  }
  const branches = new Map(environment.deploymentTriggers.edges.flatMap(({ node }) => (node.serviceId ? [[node.serviceId, node.branch] as const] : [])));

  // Everything else the environment's answer calls for, in ONE request: the project's name, every service's rendered
  // variables and, for the services that have them, their TCP proxies. One round trip instead of one per service
  // (ten for a seven-service project). An API that refuses the combined document is asked piece by piece, as before.
  const instances = environment.serviceInstances.edges.map(edge => edge.node);
  const proxied = instances.map(node => Object.keys(environment.config.services?.[node.serviceId]?.networking?.tcpProxies ?? {}).length > 0);
  let details: Details;
  try {
    details = await gql<Details>(
      `query($p: String!, $e: String!${instances.map((_node, index) => `, $s${index}: String!`).join("")}) {
  project(id: $p) { name }
${instances.map((_node, index) => `  v${index}: variables(projectId: $p, environmentId: $e, serviceId: $s${index})${proxied[index] ? `\n  t${index}: tcpProxies(environmentId: $e, serviceId: $s${index}) { domain proxyPort applicationPort }` : ""}`).join("\n")}
}`,
      { p: projectId, e: environment.id, ...Object.fromEntries(instances.map((node, index) => [`s${index}`, node.serviceId])) },
    );
  } catch (error) {
    if (/not found|unauthori[sz]ed|not authori[sz]ed/i.test(String(error))) throw error;
    const [{ project }, ...pieces] = await Promise.all([
      gql<{ project: { name: string } }>(`query($id: String!) { project(id: $id) { name } }`, { id: projectId }),
      ...instances.map(async (node, index) => {
        const [rendered, tcpProxies] = await Promise.all([
          gql<{ variables: Record<string, string> | null }>(`query($p: String!, $e: String!, $s: String!) { variables(projectId: $p, environmentId: $e, serviceId: $s) }`, { p: projectId, e: environment.id, s: node.serviceId }),
          proxied[index]
            ? gql<{ tcpProxies: ServiceFacts["tcpProxies"] }>(`query($e: String!, $s: String!) { tcpProxies(environmentId: $e, serviceId: $s) { domain proxyPort applicationPort } }`, { e: environment.id, s: node.serviceId })
            : Promise.resolve({ tcpProxies: [] }),
        ]);
        return { [`v${index}`]: rendered.variables, [`t${index}`]: tcpProxies.tcpProxies };
      }),
    ]);
    details = Object.assign({ project }, ...pieces) as Details;
  }
  const project = details.project;

  const services = await Promise.all(
    environment.serviceInstances.edges.map(async ({ node }, index): Promise<ServiceFacts> => {
      const { serviceId, serviceName, latestDeployment, activeDeployments, domains, ...instance } = node;
      const config = environment.config.services?.[serviceId] ?? {};
      const rendered = { variables: (details[`v${index}`] as Record<string, string> | null | undefined) ?? null };
      const tcpProxies = { tcpProxies: (details[`t${index}`] as ServiceFacts["tcpProxies"] | undefined) ?? [] };
      // What runs is the newest active deployment that succeeded. The latest
      // deployment may be a failed build on top of it.
      let deployed = (activeDeployments ?? []).find(deployment => deployment.status === "SUCCESS") ?? (latestDeployment?.status === "SUCCESS" ? latestDeployment : undefined);
      if (!deployed && latestDeployment) {
        const { deployments } = await gql<{ deployments: { edges: Array<{ node: DeploymentNode }> } }>(
          `query($input: DeploymentListInput!) { deployments(first: 1, input: $input) { edges { node { ${DEPLOYMENT} } } } }`,
          { input: { projectId, environmentId: environment.id, serviceId, status: { in: ["SUCCESS"] } } },
        );
        deployed = deployments.edges[0]?.node;
      }
      return {
        id: serviceId,
        name: serviceName,
        config,
        instance,
        ...(branches.has(serviceId) ? { branch: branches.get(serviceId)! } : {}),
        ...(deployed ? { deployed: deploymentFacts(deployed) } : {}),
        ...(latestDeployment && latestDeployment.id !== deployed?.id ? { latest: deploymentFacts(latestDeployment) } : {}),
        serviceDomains: domains?.serviceDomains ?? [],
        customDomains: domains?.customDomains ?? [],
        tcpProxies: tcpProxies.tcpProxies,
        rendered: rendered.variables ?? {},
        sealed: sealed.get(serviceId) ?? [],
      };
    }),
  );

  return {
    version: 1,
    fetchedAt: new Date().toISOString(),
    endpoint,
    project: { id: projectId, name: project.name },
    environment: { id: environment.id, name: environment.name },
    services: services.sort((a, b) => a.name.localeCompare(b.name)),
    volumes: environment.volumeInstances.edges.map(({ node }) => ({
      id: node.volume.id,
      name: node.volume.name,
      instanceId: node.id,
      externalId: node.externalId ?? null,
      mountPath: node.mountPath,
      serviceId: node.serviceId ?? null,
      sizeMB: node.sizeMB ?? environment.config.volumes?.[node.volume.id]?.sizeMB ?? null,
      region: node.region ?? environment.config.volumes?.[node.volume.id]?.region ?? null,
      state: node.state ?? null,
    })),
    buckets: environment.bucketInstances.edges.map(({ node }) => ({ id: node.bucket.id, name: node.bucket.name, region: node.region ?? null })),
    sharedVariables: environment.config.sharedVariables ?? {},
  };
}

// ---- what leaves this machine ----------------------------------------------------

/**
 * The part of an environment's facts a sandbox is handed. A sandbox runs the project's own file on forks of some of
 * the environment's volumes; the one thing it needs from the environment's secrets is what each mounted volume's data
 * was initialised with (a Postgres volume keeps its password). So of every variable VALUE that was read:
 *
 *   - for a service in `keep` (one whose volume the sandbox mounts a fork of): only the database recipe's own
 *     variables are kept in `rendered` (the generated password, the user and database names, the data directory).
 *     Nothing that carries an address of the environment (DATABASE_URL, DATABASE_PUBLIC_URL, a proxy);
 *   - for every other service: nothing of `rendered`;
 *   - as written (`config.variables`, shared variables): anything generated, anything that looks like a credential
 *     and any URL with credentials in it is taken out. A service's withheld names join its `sealed` list, which the
 *     planner already reads as "kept on Railway"; a withheld shared variable is simply absent.
 *
 * Structure, deployments, images, domains and volumes are untouched: the plan's shape does not change.
 * Pure. Returns what it kept and how much it withheld, by NAME only.
 */
export function scopeSnapshot(facts: EnvironmentFacts, keep: string[]): { facts: EnvironmentFacts; kept: Record<string, string[]>; withheld: number } {
  const kept: Record<string, string[]> = {};
  let withheld = 0;
  const secretAsWritten = (name: string, entry: ConfigVariable | string | null): boolean => {
    const config = variableOf(entry);
    const text = config.value ?? config.defaultValue ?? "";
    return Boolean(config.generator) || looksSecret(name, text) || /:\/\/[^/\s@]*:[^/\s@]*@/.test(text);
  };
  const services = facts.services.map(service => {
    const written = service.config.variables ?? {};
    const hidden = Object.entries(written).filter(([name, entry]) => secretAsWritten(name, entry)).map(([name]) => name);
    let rendered: Record<string, string> = {};
    if (keep.includes(service.name)) {
      const image = service.config.source?.image ?? service.instance.source?.image ?? service.deployed?.image;
      const engine = databaseEngine(image ?? undefined, Object.keys({ ...written, ...service.rendered }), true);
      const own = Object.entries(DATABASE_RECIPES[engine ?? ""]?.variables ?? {}).filter(([, entry]) => entry.generator !== undefined || !(entry.value ?? "").includes("${{")).map(([name]) => name);
      rendered = Object.fromEntries(own.filter(name => typeof service.rendered[name] === "string").map(name => [name, service.rendered[name]!]));
      kept[service.name] = Object.keys(rendered).sort();
    }
    withheld += Object.keys(service.rendered).length - Object.keys(rendered).length + hidden.length;
    return {
      ...service,
      config: { ...service.config, ...(service.config.variables ? { variables: Object.fromEntries(Object.entries(written).filter(([name]) => !hidden.includes(name))) } : {}) },
      rendered,
      sealed: [...new Set([...service.sealed, ...hidden])],
    };
  });
  const shared = Object.entries(facts.sharedVariables).filter(([name, entry]) => !secretAsWritten(name, entry));
  withheld += Object.keys(facts.sharedVariables).length - shared.length;
  return { facts: { ...facts, services, sharedVariables: Object.fromEntries(shared) }, kept, withheld };
}

// ---- facts -> graph --------------------------------------------------------

const TEMPLATE = /\$\{\{[^}]*\}\}/;
const SECRET_NAME = /(PASS|SECRET|TOKEN|CREDENTIAL|PRIVATE|SIGNING|SALT|DSN|(^|_)(KEY|AUTH|JWT|COOKIE|SESSION)(_|$)|API_?KEY|ACCESS_?KEY)/i;
const SECRET_PREFIX = /^(sk|pk|rk)_(live|test)_|^gh[pousr]_|^github_pat_|^xox[abprs]-|^eyJ[A-Za-z0-9_-]{10,}\.|^-----BEGIN |^AKIA[0-9A-Z]{12}|^ya29\.|^glpat-|^npm_|^sk-[A-Za-z0-9]/;

/**
 * Whether a variable read from a live environment is treated as a credential
 * (masked wherever it is printed). Errs towards yes: a value that is hidden
 * needlessly costs a `--show-values`; one that is printed cannot be unprinted.
 */
export function looksSecret(name: string, value: string): boolean {
  if (!value) return false;
  // Ports, counts, flags and plain words configure; they do not authenticate.
  if (/^(\d{1,9}|true|false|yes|no|on|off|null|none)$/i.test(value)) return false;
  if (SECRET_PREFIX.test(value)) return true;
  // A URL that carries a password written out (not a reference to one).
  const userinfo = value.match(/[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:([^@\s/]+)@/i);
  if (userinfo && !TEMPLATE.test(userinfo[1]!)) return true;
  if (TEMPLATE.test(value)) return false;
  if (SECRET_NAME.test(name)) return true;
  // Long and random-looking: one unbroken run mixing letters and digits.
  if (/^[A-Za-z0-9+/_=-]{24,}$/.test(value) && /[0-9]/.test(value) && /[A-Za-z]/.test(value) && !/^[a-z]+(-[a-z0-9]+)+$/.test(value)) return true;
  return false;
}

const ENGINE_IMAGES: Array<[NonNullable<Resource["engine"]>, RegExp]> = [
  ["postgres", /(^|\/)(postgres|postgres-ssl|postgis|pgvector|timescaledb(-ha)?|postgresql)([:@]|$)/i],
  ["redis", /(^|\/)(redis|redis-stack(-server)?|valkey|keydb|dragonfly)([:@]|$)/i],
  ["mysql", /(^|\/)(mysql|mariadb|mysql-server)([:@]|$)/i],
  ["mongo", /(^|\/)(mongo|mongodb|mongodb-community-server)([:@]|$)/i],
];
const ENGINE_VARIABLES: Record<string, string[]> = {
  postgres: ["POSTGRES_PASSWORD", "PGDATA", "PGPASSWORD"],
  redis: ["REDIS_PASSWORD", "REDISPASSWORD", "REDIS_URL"],
  mysql: ["MYSQL_ROOT_PASSWORD", "MYSQLPASSWORD"],
  mongo: ["MONGO_INITDB_ROOT_PASSWORD", "MONGOPASSWORD"],
};

/** The database engine a service is, judged by its image and backed up by its variables or a volume. */
export function databaseEngine(image: string | undefined, variableNames: string[], hasVolume: boolean): Resource["engine"] | undefined {
  if (!image) return undefined;
  const engine = ENGINE_IMAGES.find(([, pattern]) => pattern.test(image))?.[0];
  if (!engine) return undefined;
  return hasVolume || ENGINE_VARIABLES[engine]!.some(name => variableNames.includes(name)) ? engine : undefined;
}

export interface Converted {
  project: ProjectDefinition;
  /** By service name: what each service's running deployment is. */
  deployed: Record<string, DeployedImage>;
  /** By service name: the variables it really runs with (resolved). Secrets. */
  credentials: Record<string, Record<string, string>>;
  notes: Note[];
}

const variableOf = (value: ConfigVariable | string | null | undefined): ConfigVariable => (typeof value === "string" ? { value } : (value ?? {}));

function commands(value: unknown): string[] | undefined {
  if (typeof value === "string") return value ? [value] : undefined;
  if (Array.isArray(value)) {
    const list = value.filter((item): item is string => typeof item === "string" && item.length > 0);
    return list.length ? list : undefined;
  }
  return undefined;
}

export function toProject(facts: EnvironmentFacts): Converted {
  const notes: Note[] = [];
  const volumeById = new Map(facts.volumes.map(volume => [volume.id, volume]));

  // Addresses the environment's own domains appear under. A variable that
  // spells one out (rather than referencing it) would point a local service
  // at the live environment, so each is turned back into the reference it
  // stands for and the local plan re-points it like any other.
  const rewrites: Array<{ from: string; to: string }> = [];
  for (const service of facts.services) {
    for (const proxy of service.tcpProxies) {
      rewrites.push({ from: `${proxy.domain}:${proxy.proxyPort}`, to: `\${{${service.name}.RAILWAY_TCP_PROXY_DOMAIN}}:\${{${service.name}.RAILWAY_TCP_PROXY_PORT}}` });
    }
    const domains = [...service.serviceDomains.map(domain => domain.domain), ...service.customDomains.map(domain => domain.domain), ...Object.keys(service.config.networking?.serviceDomains ?? {}), ...Object.keys(service.config.networking?.customDomains ?? {})];
    for (const domain of new Set(domains)) rewrites.push({ from: domain, to: `\${{${service.name}.RAILWAY_PUBLIC_DOMAIN}}` });
  }
  rewrites.sort((a, b) => b.from.length - a.from.length);
  const repoint = (owner: string, name: string, value: string): string => {
    let next = value;
    for (const { from, to } of rewrites) {
      if (!next.includes(from)) continue;
      next = next.replaceAll(from, to);
      notes.push({ subject: owner, message: `${name} spells out ${from}; read as ${to} so it points at this copy, not the live environment` });
    }
    return next;
  };

  const translate = (owner: string, variables: Record<string, ConfigVariable | string | null> | null | undefined, sealed: string[]): Record<string, VariableValue> => {
    const out: Record<string, VariableValue> = {};
    for (const [name, entry] of Object.entries(variables ?? {})) {
      const config = variableOf(entry);
      if (sealed.includes(name) && !config.value) {
        // A sealed variable's value never leaves Railway, like preserve() in a file.
        out[name] = { type: "preserve" };
        continue;
      }
      const written = config.value ?? config.defaultValue ?? "";
      const value = repoint(owner, name, written);
      const secret = Boolean(config.generator && !TEMPLATE.test(value)) || looksSecret(name, value);
      out[name] = {
        type: "literal",
        value,
        from: "environment",
        ...(config.generator ? { generator: config.generator.replace(/^\$\{\{\s*|\s*\}\}$/g, "") } : {}),
        ...(secret ? { secret: true } : {}),
      };
    }
    for (const name of sealed) out[name] ??= { type: "preserve" };
    return out;
  };

  const resources: Resource[] = [];
  const deployed: Converted["deployed"] = {};
  const credentials: Converted["credentials"] = {};

  for (const service of facts.services) {
    const { config, instance } = service;
    const image = config.source?.image ?? instance.source?.image ?? undefined;
    const repo = config.source?.repo ?? instance.source?.repo ?? undefined;
    const mounts = Object.entries(config.volumeMounts ?? {}).flatMap(([volumeId, mount]) => {
      const volume = volumeById.get(volumeId);
      const mountPath = mount?.mountPath ?? volume?.mountPath;
      return mountPath ? [[volume?.name ?? volumeId, { mountPath }] as const] : [];
    });
    // A volume instance attached to the service that the config does not list.
    for (const volume of facts.volumes) {
      if (volume.serviceId === service.id && !mounts.some(([name]) => name === volume.name)) mounts.push([volume.name, { mountPath: volume.mountPath }]);
    }
    const engine = databaseEngine(image ?? undefined, Object.keys(config.variables ?? {}), mounts.length > 0);
    const isFunction = /^ghcr\.io\/railwayapp\/function-/.test(image ?? "");

    const live = config.deploy ?? {};
    const preDeploy = commands(live.preDeployCommand) ?? commands(instance.preDeployCommand);
    const restart = (live.restartPolicyType ?? instance.restartPolicyType ?? undefined) as DeployConfig["restartPolicyType"] | undefined;
    const deploy: DeployConfig = {
      ...(live.startCommand ?? instance.startCommand ? { startCommand: live.startCommand ?? instance.startCommand } : {}),
      ...(preDeploy ? { preDeployCommand: preDeploy } : {}),
      ...(live.healthcheckPath ?? instance.healthcheckPath ? { healthcheckPath: live.healthcheckPath ?? instance.healthcheckPath } : {}),
      ...(live.healthcheckTimeout ?? instance.healthcheckTimeout ? { healthcheckTimeout: live.healthcheckTimeout ?? instance.healthcheckTimeout } : {}),
      ...(restart ? { restartPolicyType: restart } : {}),
      ...(live.restartPolicyMaxRetries ?? instance.restartPolicyMaxRetries ? { restartPolicyMaxRetries: live.restartPolicyMaxRetries ?? instance.restartPolicyMaxRetries } : {}),
      ...(live.cronSchedule ?? instance.cronSchedule ? { cronSchedule: live.cronSchedule ?? instance.cronSchedule } : {}),
      ...(live.multiRegionConfig ? { multiRegionConfig: live.multiRegionConfig } : live.numReplicas ?? instance.numReplicas ? { numReplicas: live.numReplicas ?? instance.numReplicas } : {}),
      ...(live.sleepApplication ?? instance.sleepApplication ? { sleepApplication: true } : {}),
    };

    const serviceDomains: Record<string, { port?: number | null }> = {};
    for (const [domain, entry] of Object.entries(config.networking?.serviceDomains ?? {})) serviceDomains[domain] = { port: entry?.port ?? null };
    for (const domain of service.serviceDomains) serviceDomains[domain.domain] ??= { port: domain.targetPort ?? null };
    const customDomains: Record<string, { port?: number | null }> = {};
    for (const [domain, entry] of Object.entries(config.networking?.customDomains ?? {})) customDomains[domain] = { port: entry?.port ?? null };
    for (const domain of service.customDomains) customDomains[domain.domain] ??= { port: domain.targetPort ?? null };
    const tcpProxies: Record<string, unknown> = { ...(config.networking?.tcpProxies ?? {}) };
    for (const proxy of service.tcpProxies) tcpProxies[String(proxy.applicationPort)] ??= {};
    const networking = {
      ...(Object.keys(serviceDomains).length ? { serviceDomains } : {}),
      ...(Object.keys(customDomains).length ? { customDomains } : {}),
      ...(Object.keys(tcpProxies).length ? { tcpProxies } : {}),
    };

    const rootDirectory = config.source?.rootDirectory ?? instance.rootDirectory ?? undefined;
    const builder = config.build?.builder ?? instance.builder ?? undefined;
    const build = {
      ...(builder ? { builder } : {}),
      ...(config.build?.buildCommand ?? instance.buildCommand ? { buildCommand: config.build?.buildCommand ?? instance.buildCommand } : {}),
      ...(config.build?.dockerfilePath ?? instance.dockerfilePath ? { dockerfilePath: config.build?.dockerfilePath ?? instance.dockerfilePath } : {}),
    };
    const variables = translate(service.name, config.variables, service.sealed);
    const common = {
      name: service.name,
      ...(Object.keys(deploy).length ? { deploy } : {}),
      ...(Object.keys(networking).length ? { networking } : {}),
      ...(Object.keys(variables).length ? { variables } : {}),
      ...(mounts.length ? { volumeMounts: Object.fromEntries(mounts) } : {}),
    };

    if (engine) {
      resources.push({ address: `database.${service.name}`, type: "database", kind: "database", engine, image: image!, source: { type: "image", image: image! }, ...common });
      if (!mounts.length) notes.push({ subject: service.name, message: `runs ${image} with no volume in the environment; its data here lasts as long as its container` });
    } else if (image) {
      resources.push({ address: `service.${service.name}`, type: "service", kind: isFunction ? "function" : "image", source: { type: "image", image }, ...common });
    } else {
      // Code: a repository, or a directory someone deployed with `railway up`.
      if (builder && !["RAILPACK", "DOCKERFILE"].includes(builder) && !build.dockerfilePath) {
        notes.push({ subject: service.name, message: `the environment builds it with ${builder}; a build from the working tree here uses Railpack` });
      }
      resources.push({
        address: `service.${service.name}`,
        type: "service",
        kind: repo ? "github" : "empty",
        source: repo
          ? { type: "github", repo, ...(config.source?.branch ?? service.branch ? { branch: config.source?.branch ?? service.branch } : {}), ...(rootDirectory ? { rootDirectory } : {}) }
          : { type: "empty", ...(rootDirectory ? { rootDirectory } : {}) },
        ...(Object.keys(build).length ? { build } : {}),
        ...common,
      });
    }

    const running = service.deployed;
    if (running?.image) {
      deployed[service.name] = {
        image: running.image,
        ...(running.imageDigest ? { digest: running.imageDigest } : {}),
        deploymentId: running.id,
        startCommand: deploy.startCommand ?? null,
        preDeployCommand: deploy.preDeployCommand ?? null,
        ...(mounts.length ? { mounts: Object.fromEntries(mounts.map(([name, mount]) => [name, mount.mountPath])) } : {}),
      };
    } else if (!image) {
      notes.push({
        subject: service.name,
        message: running
          ? "its running deployment does not name an image, so it is built from the working tree"
          : `has no successful deployment${service.latest ? ` (the latest is ${service.latest.status})` : ""}, so there is no built image to run; it is built from the working tree`,
      });
    }
    credentials[service.name] = service.rendered;
  }

  for (const volume of facts.volumes) {
    resources.push({ address: `volume.${volume.name}`, type: "volume", name: volume.name, config: { ...(volume.region ? { region: volume.region } : {}), ...(volume.sizeMB ? { sizeMB: volume.sizeMB } : {}) } });
  }
  for (const bucket of facts.buckets) {
    resources.push({ address: `bucket.${bucket.name}`, type: "bucket", name: bucket.name, config: { ...(bucket.region ? { region: bucket.region } : {}) } });
  }

  const sharedVariables = translate("shared", facts.sharedVariables, []);
  return {
    project: { name: facts.project.name, resources, ...(Object.keys(sharedVariables).length ? { sharedVariables } : {}) },
    deployed,
    credentials,
    notes,
  };
}

/**
 * A service the slice names as `tree` is the one being edited: its code, how
 * it is built and the commands it starts with come from the working tree's
 * IaC file when there is one. Its variables, like everyone else's, stay the
 * environment's.
 */
export function withTree(live: ProjectDefinition, file: ProjectDefinition | undefined, tree: string[]): ProjectDefinition {
  if (!tree.length || !file) return live;
  return {
    ...live,
    resources: live.resources.map(resource => {
      if (resource.type !== "service" || !tree.includes(resource.name)) return resource;
      const local = file.resources.find(candidate => candidate.type === "service" && candidate.name === resource.name);
      if (!local) return resource;
      const { startCommand: _start, preDeployCommand: _preDeploy, ...kept } = resource.deploy ?? {};
      return {
        ...resource,
        kind: local.kind,
        source: local.source,
        build: local.build,
        deploy: {
          ...kept,
          ...(local.deploy?.startCommand ? { startCommand: local.deploy.startCommand } : {}),
          ...(local.deploy?.preDeployCommand ? { preDeployCommand: local.deploy.preDeployCommand } : {}),
        },
      } as Resource;
    }),
  };
}

// ---- file vs live ----------------------------------------------------------

export interface Difference {
  /** Resource name. */
  resource: string;
  /** What differs: "source", "start command", "variable NAME", ... */
  field: string;
  /** As the IaC file has it; absent when the file does not have it at all. */
  file?: string;
  /** As the live environment has it. */
  environment?: string;
}

const short = (text: string, size = 72): string => (text.length > size ? `${text.slice(0, size - 1)}…` : text);

function sourceText(resource: Resource): string {
  const image = resource.image ?? resource.source?.image;
  if (image) return `image ${image}`;
  if (resource.source?.type === "github" && resource.source.repo) return `github ${resource.source.repo}${resource.source.rootDirectory ? ` (${resource.source.rootDirectory})` : ""}`;
  return `code in ./${(resource.source?.rootDirectory ?? "").replace(/^\/+/, "") || "."}`;
}

function replicas(resource: Resource): { total: number; text: string } {
  const regions = Object.entries(resource.deploy?.multiRegionConfig ?? {}).filter(([, region]) => region?.numReplicas);
  if (regions.length) return { total: regions.reduce((sum, [, region]) => sum + (region!.numReplicas ?? 0), 0), text: regions.map(([region, value]) => `${value!.numReplicas} in ${region}`).join(", ") };
  const total = resource.deploy?.numReplicas ?? 1;
  return { total, text: String(total) };
}

/** Where a resource mounts volumes. Paths are what is compared: a volume's name is a label. */
function mountPaths(resource: Resource): string[] {
  const paths = [
    ...Object.values(resource.volumeAttachments ?? {}).map(attachment => attachment.mountPath),
    ...Object.values(resource.volumeMounts ?? {}).flatMap(mount => (mount?.mountPath ? [mount.mountPath] : [])),
  ];
  if (!paths.length && resource.type === "database" && resource.defaultMountPath) paths.push(resource.defaultMountPath);
  return paths.sort();
}

/** A variable as text that can be compared and printed: the template, never a secret's value. */
function variableText(name: string, value: VariableValue | undefined, byAddress: Map<string, Resource>): string | undefined {
  if (!value) return undefined;
  switch (value.type) {
    case "reference":
      return `\${{${byAddress.get(value.resource)?.name ?? value.resource}.${value.output}}}`;
    case "sharedReference":
      return `\${{shared.${value.name}}}`;
    case "preserve":
      return "(kept on Railway)";
    case "raw":
    case "literal": {
      const config = value.type === "raw" ? value.value : value;
      if (config.generator) return "(secret)";
      const text = config.value ?? config.defaultValue ?? "";
      if ((value.type === "literal" && value.secret) || looksSecret(name, text)) return "(secret)";
      return text;
    }
    default:
      return undefined;
  }
}

/**
 * What differs between the IaC file and the live environment, resource by
 * resource. Secrets are compared by presence only: a generated or preserved
 * secret in the file and a value in the environment are the same thing.
 */
export function differences(file: ProjectDefinition, live: ProjectDefinition): Difference[] {
  const out: Difference[] = [];
  const kinds = (resource: Resource) => (resource.type === "database" ? "service" : resource.type);
  const fileByAddress = new Map(file.resources.map(resource => [resource.address, resource]));
  const liveByAddress = new Map(live.resources.map(resource => [resource.address, resource]));
  const id = (resource: Resource) => `${kinds(resource)}\0${resource.name}`;
  const liveById = new Map(live.resources.map(resource => [id(resource), resource]));
  const fileById = new Map(file.resources.map(resource => [id(resource), resource]));
  const label = (resource: Resource) => (resource.type === "database" ? `${resource.engine ?? "database"}` : resource.kind === "function" ? "function" : resource.type);
  // A volume the file gives a database implicitly has no resource of its own.
  const implied = (resource: Resource) => resource.type === "volume";

  for (const resource of file.resources) {
    if (resource.type === "group" || liveById.has(id(resource))) continue;
    if (implied(resource)) continue;
    out.push({ resource: resource.name, field: label(resource), file: "declared" });
  }
  for (const resource of live.resources) {
    if (resource.type === "group" || fileById.has(id(resource))) continue;
    if (implied(resource)) continue;
    out.push({ resource: resource.name, field: label(resource), environment: "exists" });
  }

  for (const local of file.resources) {
    const remote = liveById.get(id(local));
    if (!remote || (local.type !== "service" && local.type !== "database")) continue;
    const compare = (field: string, a: string | undefined, b: string | undefined) => {
      if ((a ?? "") !== (b ?? "")) out.push({ resource: local.name, field, ...(a ? { file: short(a) } : {}), ...(b ? { environment: short(b) } : {}) });
    };
    compare("source", sourceText(local), sourceText(remote));
    compare("start command", local.deploy?.startCommand ?? undefined, remote.deploy?.startCommand ?? undefined);
    compare("pre-deploy", (local.deploy?.preDeployCommand ?? []).join(" && ") || undefined, (remote.deploy?.preDeployCommand ?? []).join(" && ") || undefined);
    compare("healthcheck", local.deploy?.healthcheckPath ?? undefined, remote.deploy?.healthcheckPath ?? undefined);
    compare("cron", local.deploy?.cronSchedule ?? undefined, remote.deploy?.cronSchedule ?? undefined);
    // One replica is one replica, whichever single region it is in.
    const [here, there] = [replicas(local), replicas(remote)];
    if (here.total !== there.total || (here.text !== there.text && here.text.includes(" in ") && there.text.includes(" in ") && (here.total > 1 || there.total > 1))) compare("replicas", here.text, there.text);
    compare("volume mounted at", mountPaths(local).join(", ") || undefined, mountPaths(remote).join(", ") || undefined);
    compare("custom domains", Object.keys(local.networking?.customDomains ?? {}).sort().join(", ") || undefined, Object.keys(remote.networking?.customDomains ?? {}).sort().join(", ") || undefined);

    // A database's standard variables are implied by its engine in a file and
    // spelled out in an environment; that is not a difference.
    const recipe = local.type === "database" || remote.type === "database" ? DATABASE_RECIPES[local.engine ?? remote.engine ?? ""]?.variables ?? {} : {};
    const names = new Set([...Object.keys(local.variables ?? {}), ...Object.keys(remote.variables ?? {})]);
    for (const name of [...names].sort()) {
      const a = variableText(name, local.variables?.[name], fileByAddress);
      const b = variableText(name, remote.variables?.[name], liveByAddress);
      if (a === undefined && name in recipe) continue;
      if (a === b) continue;
      // The file holds a secret's recipe, the environment its value.
      if (a !== undefined && b !== undefined && [a, b].every(text => text === "(secret)" || text === "(kept on Railway)")) continue;
      out.push({ resource: local.name, field: `variable ${name}`, ...(a !== undefined ? { file: short(a) || '""' } : {}), ...(b !== undefined ? { environment: short(b) || '""' } : {}) });
    }
  }
  return out;
}
