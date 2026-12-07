// A bare `node --test` runs every file under test/ as a test: this file is a live entry (Docker on this machine) and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { join } from "node:path";
import { conformanceSuite } from "./harness/conformance.ts";
import { demoSuite } from "./harness/demo.ts";
import { REPO, Report } from "./harness/lib.ts";
import { raildevSuite } from "./harness/raildev.ts";
import { scenarioSuite } from "./harness/scenarios.ts";

// node test/run.ts [--name macos] [--suite demo,scenarios,conformance,raildev] [--only <scenario>]
//
// Retired with the old path (decision workspace-is-the-only-path): the `sync` suite (it proved the follower sending this
// machine's tree into a sandbox, which no longer exists) and the `internet` suite (it used a sandbox on Railway's
// production platform, which rlocal now refuses to make).
//
// Runs the chosen suites against real containers and writes
// test/reports/<name>.json. Exit code 1 if any check failed.

const args = process.argv.slice(2);
const option = (name: string) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const name = option("name") ?? "local";
const suites = (option("suite") ?? "demo,scenarios").split(",");
const report = new Report(name);

// A suite that throws is a failed check; the report is still written.
const guarded = async (label: string, run: () => Promise<void>) => {
  try {
    await run();
  } catch (error) {
    report.check(`${label} suite ran to the end`, false, error instanceof Error ? (error.stack ?? error.message).split("\n").slice(0, 3).join(" | ") : String(error));
  }
};
if (suites.includes("demo")) await guarded("demo", () => demoSuite(report));
if (suites.includes("scenarios")) await scenarioSuite(report, option("only"));
if (suites.includes("conformance")) await guarded("conformance", () => conformanceSuite(report));
if (suites.includes("raildev")) await guarded("raildev", () => raildevSuite(report));

const file = join(REPO, "test", "reports", `${name}.json`);
report.write(file);
const failed = report.failed;
console.log(`\n${failed.length ? `${failed.length} of ${report.checks.length} checks FAILED` : `${report.checks.length} of ${report.checks.length} checks passed`}  (${file.replace(`${REPO}/`, "")})`);
for (const check of failed) console.log(`  ✗ ${check.suite}: ${check.name}  ${check.detail}`);
process.exit(failed.length ? 1 : 0);
