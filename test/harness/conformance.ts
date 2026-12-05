import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { evaluate } from "../../src/evaluate.ts";
import { planLocal } from "../../src/plan.ts";
import { DATABASE_RECIPES } from "../../src/recipes.ts";
import { REPO } from "./lib.ts";
import type { Report } from "./lib.ts";

// The Railway CLI is the reference implementation: it evaluates the same file
// and compiles the graph it sends to Railway. `railway config plan --json`
// prints that graph without changing anything, so for every fixture this
// compares what rlocal evaluated with what the CLI evaluated, resource by
// resource.
//
// Needs the `railway` CLI, a login and a linked project (the plan is computed
// against it). Skipped, and reported as skipped, when any of those is missing.

interface CliPlan {
  ok: boolean;
  diagnostics: Array<{ severity: string; path: string; message: string }>;
  desiredGraph: { project: { name: string }; resources: Array<Record<string, unknown>> } | null;
}

// Null, empty objects and empty arrays mean "not set" on both sides.
function prune(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(prune);
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([key, child]) => [key, prune(child)] as const)
      .filter(([, child]) => child != null && !(typeof child === "object" && !Array.isArray(child) && Object.keys(child as object).length === 0));
    return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
  }
  return value;
}

// Every field the CLI's graph carries. A database's image is compared through
// `source.image`; `output` and `defaultMountPath` are SDK-side hints the CLI
// does not print.
const COMPARED = ["type", "name", "kind", "engine", "source", "build", "deploy", "networking", "variables", "volumeAttachments", "config"];

function comparable(resource: Record<string, unknown>): string {
  return JSON.stringify(prune(Object.fromEntries(COMPARED.map(key => [key, resource[key]]))));
}

function cliPlan(file: string): CliPlan | { error: string } {
  // `railway/iac` finds the CLI that is evaluating it through `$_`, which a
  // shell sets and a spawning program inherits stale. Without it the SDK
  // falls back to `railway` on PATH, which is what is running here.
  const { _: _stale, ...env } = process.env;
  const result = spawnSync("railway", ["config", "plan", "--json", "--file", file], { cwd: REPO, encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) return { error: "railway CLI not found" };
  try {
    return JSON.parse(result.stdout) as CliPlan;
  } catch {
    return { error: (result.stderr || result.stdout).trim().split("\n").pop() ?? "no output" };
  }
}

export async function conformanceSuite(report: Report): Promise<void> {
  report.suite("conformance: the same graph the Railway CLI evaluates");
  const files: Array<[string, string]> = [
    ["demo", join(REPO, "demo", ".railway", "railway.ts")],
    ...readdirSync(join(REPO, "test", "fixtures", "sdk-examples"))
      .filter(name => name.endsWith(".ts"))
      .map(name => [`sdk example ${name}`, join(REPO, "test", "fixtures", "sdk-examples", name)] as [string, string]),
    ...["stack", "clients", "cron", "variants", "warnings", "ports", "unhealthy"].map(name => [`fixture ${name}`, join(REPO, "test", "fixtures", "scenarios", name, ".railway", "railway.ts")] as [string, string]),
  ];

  const probe = cliPlan(files[0]![1]);
  if ("error" in probe) {
    report.check("railway CLI is logged in with a linked project", false, `skipped: ${probe.error}`);
    return;
  }

  for (const [label, file] of files) {
    const cli = label === "demo" ? probe : cliPlan(file);
    if ("error" in cli || !cli.desiredGraph) {
      report.check(`${label}: the CLI evaluates it`, false, "error" in cli ? cli.error : "no graph");
      continue;
    }
    // The CLI evaluated the file as the linked environment; evaluate it the
    // same way here so a file that branches on the environment agrees.
    const mine = evaluate(file, { environment: "production", command: "plan" });
    const theirs = new Map(cli.desiredGraph.resources.map(resource => [String(resource.address), resource]));
    const differing: string[] = [];
    for (const resource of mine.project.resources) {
      if (resource.type === "group") continue;
      const other = theirs.get(resource.address);
      if (!other) differing.push(`${resource.address} missing in the CLI's graph`);
      else if (comparable(resource as unknown as Record<string, unknown>) !== comparable(other)) differing.push(resource.address);
    }
    // The CLI hoists a volume declared inline on a service into a resource of
    // its own; rlocal reads it from the service's attachment. Nothing else
    // may appear on one side only.
    const extra = [...theirs.keys()].filter(address => !mine.project.resources.some(resource => resource.address === address) && !address.startsWith("volume."));
    const ok = differing.length === 0 && extra.length === 0;
    report.check(
      `${label}: every resource matches the CLI's`,
      ok,
      ok ? `${mine.project.resources.length} resources, ${cli.ok ? "plan ok" : `CLI diagnostics: ${cli.diagnostics.map(diagnostic => diagnostic.message).join("; ").slice(0, 80)}`}` : `differs: ${[...differing, ...extra.map(address => `${address} only in the CLI's`)].join(", ")}`,
    );
  }

  report.suite("conformance: the demo file is one Railway would accept");
  report.check("railway config plan reports no errors for the demo", probe.ok && probe.diagnostics.length === 0, probe.ok ? "ok, 0 diagnostics" : probe.diagnostics.map(diagnostic => diagnostic.message).join("; "));

  report.suite("conformance: Postgres variables are the CLI compiler's");
  // test/fixtures/cli-postgres-variables.json is the variable block of the
  // CLI's compiler, extracted from its source by script. rlocal's recipe must
  // be the same set with the same templates.
  const snapshot = JSON.parse(readFileSync(join(REPO, "test", "fixtures", "cli-postgres-variables.json"), "utf8")) as { variables: Record<string, { value?: string; generator?: string }> };
  const recipe = DATABASE_RECIPES.postgres!.variables;
  const drift = [...new Set([...Object.keys(snapshot.variables), ...Object.keys(recipe)])].filter(name => JSON.stringify(snapshot.variables[name]) !== JSON.stringify(recipe[name]));
  report.check("rlocal's Postgres recipe equals the compiler's variable block", drift.length === 0, drift.length ? `differs: ${drift.join(", ")}` : `${Object.keys(recipe).length} variables, templates identical`);

  const evaluated = evaluate(files[0]![1], { environment: "production", command: "plan" });
  const plan = planLocal(evaluated.project, {
    root: evaluated.root,
    environment: "production",
    routerPort: 80,
    hostPort: (_key, internal) => internal,
    secret: key => `secret:${key}`,
    overrides: {},
    resolveRepo: () => ({ directory: evaluated.root, clone: false }),
    maxReplicas: 2,
  });
  const db = plan.services.find(service => service.name === "db")!;
  report.check(
    "and DATABASE_URL resolves through those templates",
    db.env.DATABASE_URL!.value === "postgresql://postgres:secret:db.POSTGRES_PASSWORD@db.railway.internal:5432/railway",
    db.env.DATABASE_URL!.masked ?? db.env.DATABASE_URL!.value,
  );
}
