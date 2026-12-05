import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO } from "./harness/lib.ts";

// node test/mutate.ts [--only <substring>]
//
// A passing suite only means something if it can fail. Each mutation below
// breaks one behaviour of rlocal in its source, runs the part of the harness
// that is supposed to cover that behaviour, and expects it to FAIL. The source
// is restored after every mutation, whatever happens.
//
// A mutation that survives (the harness still passes) is a hole in the tests.

interface Mutation {
  /** What is being broken, in a sentence. */
  breaks: string;
  file: string;
  find: string;
  replace: string;
  /** Arguments to test/run.ts that should now fail. */
  covers: string[];
}

const scenario = (name: string) => ["--suite", "scenarios", "--only", name];

const MUTATIONS: Mutation[] = [
  {
    breaks: "pre-deploy commands are not run (replaced with `true`)",
    file: "src/compose.ts",
    find: 'entrypoint: ["/bin/sh", "-c", escape(service.preDeploy.join(" && "))],',
    replace: 'entrypoint: ["/bin/sh", "-c", "true"],',
    covers: scenario("pre-deploy command fails"),
  },
  {
    breaks: "dollar signs are no longer escaped for Compose",
    file: "src/compose.ts",
    find: 'return value.replaceAll("$", "$$$$");',
    replace: "return value;",
    covers: scenario("MySQL"),
  },
  {
    breaks: "HTTP healthchecks always pass",
    file: "src/recipes.ts",
    find: "  const safe = path.startsWith(\"/\") ? path : `/${path}`;\n  return [",
    replace: "  const safe = path.startsWith(\"/\") ? path : `/${path}`;\n  if (safe) return \"exit 0\";\n  return [",
    covers: scenario("healthcheck never passes"),
  },
  {
    breaks: "a crash-looping service is never detected",
    file: "src/cli.ts",
    find: "const looping = mine.find(row => restartCount(row.name) >= 3);",
    replace: "const looping = mine.find(row => restartCount(row.name) >= 3000);",
    covers: scenario("keeps crashing"),
  },
  {
    breaks: "a service that exits 0 and is never restarted counts as a failure",
    file: "src/cli.ts",
    find: 'const runsOnce = byKey.get(key)?.restart === "no";',
    replace: "const runsOnce = false;",
    covers: scenario("runs once"),
  },
  {
    breaks: "lost state is not detected before starting a database",
    file: "src/cli.ts",
    find: 'if (service.kind !== "database" || !state.generated.some(key => key.startsWith(`${service.name}.`))) continue;',
    replace: "if (service.kind) continue;",
    covers: scenario("state file is lost"),
  },
  {
    breaks: "a second checkout may take over a running project",
    file: "src/load.ts",
    find: "const other = existing.find(container => container.root && container.root !== evaluated.root);",
    replace: "const other = undefined as { root: string } | undefined;",
    covers: scenario("two copies"),
  },
  {
    breaks: "a busy host port is used anyway",
    file: "src/load.ts",
    find: "while (!(await usable(name, port, holder)) || portTaken(state, name, port)) {",
    replace: "while (port < 0) {",
    covers: scenario("host port is already taken"),
  },
  {
    breaks: "plan no longer reports a service that left the file",
    file: "src/diff.ts",
    find: 'if (!(service in desired)) changes.push({ service, kind: "remove", fields: ["no longer in the file"] });',
    replace: "if (!(service in desired)) continue;",
    covers: scenario("leaves the file"),
  },
  {
    breaks: "local.env values are ignored for preserve() variables",
    file: "src/plan.ts",
    find: "const local = inputs.overrides[`${resource.name}.${name}`] ?? inputs.overrides[name];",
    replace: "const local = undefined as string | undefined;",
    covers: scenario("values the file does not carry"),
  },
  {
    breaks: "the scheduler's crontab starts nothing",
    file: "src/compose.ts",
    find: ".map(service => `${service.cron} docker start ${containerName(plan, service.key)} >/dev/null 2>&1`)",
    replace: ".map(service => `${service.cron} true`)",
    covers: scenario("cron fires"),
  },
  {
    breaks: "watch mode ignores every file",
    file: "src/cli.ts",
    find: "if (ignored.test(relative(loaded.evaluated.root, path))) return;",
    replace: "if (path) return;",
    covers: scenario("watch mode"),
  },
  {
    breaks: "a failed build no longer stops `up`",
    file: "src/build.ts",
    find: "      ok: ok && Boolean(pinned),",
    replace: "      ok: true,",
    covers: scenario("build fails"),
  },
  {
    breaks: "private domains lose their .railway.internal alias",
    file: "src/compose.ts",
    find: "networks: { default: { aliases: [service.privateDomain] } },",
    replace: "networks: { default: { aliases: [] } },",
    covers: ["--suite", "demo"],
  },
  {
    breaks: "built images are tagged by build time instead of content",
    file: "src/build.ts",
    find: 'const env = (config.Env ?? []).filter(entry => !entry.startsWith("RAILPACK_BUILT_AT="));',
    replace: "const env = config.Env ?? [];",
    covers: ["--suite", "demo"],
  },
  {
    breaks: "generated secrets are printed unmasked",
    file: "src/plan.ts",
    find: 'for (const candidate of secrets) masked = masked.replaceAll(candidate, "•••");',
    replace: "for (const candidate of secrets) masked = masked.replaceAll(candidate, candidate);",
    covers: ["--suite", "demo"],
  },
];

const only = (() => {
  const index = process.argv.indexOf("--only");
  return index >= 0 ? process.argv[index + 1] : undefined;
})();

const results: Array<{ breaks: string; file: string; caught: boolean; by: string; seconds: number }> = [];

for (const mutation of MUTATIONS) {
  if (only && !mutation.breaks.includes(only)) continue;
  const path = join(REPO, mutation.file);
  const original = readFileSync(path, "utf8");
  if (original.split(mutation.find).length !== 2) {
    results.push({ breaks: mutation.breaks, file: mutation.file, caught: false, by: "MUTATION DID NOT APPLY: the source changed; update test/mutate.ts", seconds: 0 });
    console.log(`  ?  ${mutation.breaks}: pattern not found exactly once in ${mutation.file}`);
    continue;
  }
  const started = performance.now();
  let caught = false;
  let by = "";
  try {
    writeFileSync(path, original.replace(mutation.find, mutation.replace));
    const run = spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "test/run.ts", "--name", "mutation", ...mutation.covers], {
      cwd: REPO,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
      maxBuffer: 64 * 1024 * 1024,
    });
    caught = run.status !== 0;
    by = (run.stdout.match(/^  ✗ (.*)$/m)?.[1] ?? "").replace(/\s{2,}.*/, "");
  } finally {
    writeFileSync(path, original);
  }
  const seconds = (performance.now() - started) / 1000;
  results.push({ breaks: mutation.breaks, file: mutation.file, caught, by: caught ? by : "NOT CAUGHT", seconds });
  console.log(`  ${caught ? "✓ caught" : "✗ SURVIVED"}  ${mutation.breaks.padEnd(64)}  ${seconds.toFixed(0).padStart(4)}s  ${caught ? by : ""}`);
}

const survived = results.filter(result => !result.caught);
mkdirSync(join(REPO, "test", "reports"), { recursive: true });
writeFileSync(join(REPO, "test", "reports", "mutations.json"), `${JSON.stringify({ finishedAt: new Date().toISOString(), caught: results.length - survived.length, survived: survived.length, mutations: results }, null, 2)}\n`);
console.log(`\n${survived.length ? `${survived.length} of ${results.length} mutations SURVIVED` : `${results.length} of ${results.length} mutations caught`}`);
process.exit(survived.length ? 1 : 0);
