// The slice of `railway/iac`'s graph that the local runner reads. The authoring
// package owns the full types (railway-ts-sdk/src/iac/graph.ts); this file only
// names the fields we translate, so a new SDK field never breaks evaluation.

export type VariableValue =
  | {
      type: "literal";
      value?: string | null;
      generator?: string | null;
      defaultValue?: string | null;
      /** Set when the value was read from a live environment rather than written in a file. */
      from?: "environment";
      /** The value is a credential: masked wherever it is printed. */
      secret?: boolean;
    }
  | { type: "reference"; resource: string; output: string }
  | { type: "sharedReference"; name: string }
  | { type: "preserve" }
  | { type: "raw"; value: { value?: string | null; generator?: string | null; defaultValue?: string | null } };

export interface SourceConfig {
  type?: "github" | "image" | "empty" | "template";
  repo?: string | null;
  branch?: string | null;
  image?: string | null;
  rootDirectory?: string | null;
}

export interface DeployConfig {
  startCommand?: string | null;
  preDeployCommand?: string[] | null;
  numReplicas?: number | null;
  healthcheckPath?: string | null;
  healthcheckTimeout?: number | null;
  restartPolicyType?: "ON_FAILURE" | "ALWAYS" | "NEVER" | null;
  restartPolicyMaxRetries?: number | null;
  cronSchedule?: string | null;
  multiRegionConfig?: Record<string, { numReplicas?: number | null } | null> | null;
  sleepApplication?: boolean | null;
}

export interface Resource {
  address: string;
  type: "service" | "database" | "volume" | "bucket" | "group";
  name: string;
  kind?: string;
  // service + database
  source?: SourceConfig;
  build?: { builder?: string | null; buildCommand?: string | null; dockerfilePath?: string | null };
  deploy?: DeployConfig;
  networking?: {
    serviceDomains?: Record<string, { port?: number | null } | null> | null;
    customDomains?: Record<string, { port?: number | null } | null> | null;
    tcpProxies?: Record<string, unknown> | null;
  };
  variables?: Record<string, VariableValue>;
  volumeMounts?: Record<string, { mountPath?: string | null } | null>;
  volumeAttachments?: Record<string, { volume: string; mountPath: string }>;
  tracing?: unknown;
  cdn?: unknown;
  // database
  engine?: "postgres" | "mysql" | "redis" | "mongo" | "private";
  image?: string;
  output?: string;
  defaultMountPath?: string;
  // bucket / volume
  config?: { region?: string | null; sizeMB?: number | null };
}

export interface ProjectDefinition {
  name: string;
  resources: Resource[];
  /**
   * Shared variables with their values. An IaC file never carries these (they
   * live on Railway); a project read from a live environment does.
   */
  sharedVariables?: Record<string, VariableValue>;
}

// The name everything local is keyed on: the Compose project, container
// names, image tags and the `*.localhost` base domain. An instance name keeps
// a second copy of the same project (another checkout, a test run) apart.
export function projectSlug(name: string, instance?: string): string {
  return instance ? `${slugify(name)}-${slugify(instance)}` : slugify(name);
}

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "service";
}
