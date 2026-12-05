import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ProjectDefinition, Resource } from "./graph.ts";

// Evaluates `.railway/railway.ts` the way the Railway CLI does
// (cli/src/iac/eval.rs, `evaluate_javascript`): a child `node` imports the
// file, builds the context with `createRailwayContext` from the project's own
// `railway/iac`, calls the default export and prints the project definition as
// JSON. No Railway API, no login, no linked project.
//
// The context says `command: "dev"` and `environment: "local"` by default, so
// a config can branch on a local run exactly as it branches on
// `ctx.isEnvironment("production")`.
const EVAL_SCRIPT = `
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
const file = process.argv[1];
const input = JSON.parse(process.env.RAILWAY_IAC_CONTEXT || "{}");
const environment = input.environment ?? input.environmentName ?? undefined;
let ctx = {
  ...input,
  ...(environment ? { environment, environmentName: environment } : {}),
  isEnvironment: (name) => environment === name,
  randomString: (label = "random", bytes = 12) =>
    createHash("sha256").update(\`railway-iac:\${environment ?? "default"}:\${label}\`).digest("hex").slice(0, bytes * 2),
  shared: new Proxy({}, {
    get: (_t, name) => (typeof name !== "string" || name.startsWith("_") ? undefined : { type: "sharedReference", name }),
  }),
};
let sdkVersion = null;
try {
  const iac = await import("railway/iac");
  if (typeof iac.createRailwayContext === "function") ctx = iac.createRailwayContext(input);
  sdkVersion = "found";
} catch {}
const mod = await import(pathToFileURL(file).href);
let exported = mod.default ?? mod.main ?? mod.Railway ?? mod;
while (exported && typeof exported === "object" && "default" in exported && exported.name == null && exported.resources == null) {
  exported = exported.default;
}
const projectFactory = (name, definition = {}) => ({
  name,
  ...definition,
  resources: (definition.resources ?? definition.services ?? []).flat?.() ?? [],
});
const result = typeof exported === "function" ? await exported(ctx, projectFactory) : exported;
process.stdout.write(JSON.stringify({ sdk: sdkVersion, definition: result }));
`;

export interface EvalOptions {
  environment: string;
  command?: string;
}

export interface Evaluated {
  file: string;
  /** Directory that holds `.railway/`: the root code services build from. */
  root: string;
  project: ProjectDefinition;
  ms: number;
}

export function findConfigFile(cwd: string, explicit?: string): string {
  if (explicit) {
    const file = resolve(cwd, explicit);
    if (!existsSync(file)) throw new Error(`No such file: ${file}`);
    return file;
  }
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    for (const name of ["railway.ts", "railway.mts", "railway.js", "railway.mjs"]) {
      const file = join(dir, ".railway", name);
      if (existsSync(file)) return file;
    }
    if (dirname(dir) === dir) break;
  }
  throw new Error("No .railway/railway.ts found here or in any parent directory. Pass --file to point at one.");
}

export function evaluate(file: string, options: EvalOptions): Evaluated {
  const started = performance.now();
  const context = {
    command: options.command ?? "dev",
    environment: options.environment,
    environmentName: options.environment,
    features: ["variables-policy", "environments"],
  };
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--input-type=module", "-e", EVAL_SCRIPT, "--", file],
    {
      cwd: dirname(file),
      encoding: "utf8",
      env: { ...process.env, RAILWAY_IAC_CONTEXT: JSON.stringify(context) },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (result.status !== 0) {
    const stderr = (result.stderr ?? "").trim();
    if (/Cannot find package 'railway'/.test(stderr)) {
      throw new Error(`${file} imports "railway/iac", but the package is not installed. Run \`npm install railway\` next to it.`);
    }
    throw new Error(`Could not evaluate ${file}:\n${stderr || result.error?.message || "node exited with an error"}`);
  }
  let payload: { definition?: { name?: string; resources?: unknown[] } };
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    throw new Error(`${file} did not produce a project definition (is the default export a defineRailway(...) program?)`);
  }
  const definition = payload.definition;
  if (!definition || typeof definition !== "object" || !Array.isArray(definition.resources)) {
    throw new Error(`${file} did not return project(name, { resources }).`);
  }
  const resources = (definition.resources.flat(Infinity) as Resource[]).map(normalizeResource);
  const railwayDir = dirname(file);
  return {
    file,
    root: railwayDir.endsWith(".railway") ? dirname(railwayDir) : railwayDir,
    project: { name: definition.name ?? "app", resources },
    ms: performance.now() - started,
  };
}

// Same defaults as the CLI's `normalize_project`: a resource without an
// address gets `<type>.<name>`.
function normalizeResource(resource: Resource): Resource {
  const type = resource.type ?? "service";
  return { ...resource, type, address: resource.address ?? `${type}.${resource.name}` };
}
