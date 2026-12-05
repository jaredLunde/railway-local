import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { raildevGql } from "../../src/raildev.ts";
import { ROOT, loadLedger, runCheck } from "./lib.ts";

// What agents left behind on raildev: every sandbox and template in the fixture environments, the harness lock, the
// slot directories and harness processes. Writes test/reports/strays.json, which ledger row D4 reads.
//
//   npm run strays
//
// Needs raildev up (it asks Backboard through src/raildev.ts's GraphQL helper). It creates and destroys nothing.
// The ledger itself never calls raildev: it only reads the report, and counts it for the hours row D4 states.
//
// Rules:
//   - A live sandbox in a fixture environment is a stray, whoever owns it. One that belongs to a run in progress is
//     listed with its owner and still fails, so this report cannot stay green after that run ends without cleaning up.
//   - rlocal keeps ONE automatic template per project by design (`auto-<project>-<hash>`, src/sandbox.ts
//     `autoTemplateName`; a new one replaces the old). That single template is not a stray. A second automatic
//     template in the same project is, and so is every template with any other name.
//   - The lock, slot and process checks are row D4's own command checks, run here as the ledger runs them.

// As the benchmarks do: without a token in the environment, rlocal asks the monorepo checkout for one (`raildev token`).
process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");
const startedAt = new Date().toISOString();
const FIXTURES = [
  { name: "launchpad app (test/fixtures/raildev-launchpad-app.json)", project: "6059c10a-b5a2-40e3-bccd-ad08c635e5ef" },
  { name: "toy (test/fixtures/raildev-prod.json)", project: "66436068-b2c0-4411-8be8-3af7be28991d" },
  { name: "ship (test/fixtures/raildev-ship.json)", project: "dc52f5c7-2cc5-4916-aa60-9e5494b15675" },
  { name: "sandbox-rbs-fixture", project: "0899fd71-8772-45d4-86da-d719c2b40693" },
];
/** What is known about an id or a template name (who made it, who owns it), passed in by whoever runs this. */
const KNOWN: Record<string, { createdBy: string; owner: string }> = JSON.parse(process.env.STRAYS_KNOWN ?? "{}");
const unknown = { createdBy: "not determined", owner: "not determined" };
const AUTOMATIC = /^auto-.+-[0-9a-f]{16}$/;

const environments: any[] = [];
for (const fixture of FIXTURES) {
  const { project } = await raildevGql<any>(`query($id: String!) { project(id: $id) { name environments { edges { node { id name } } } } }`, { id: fixture.project });
  for (const { node: env } of project.environments.edges) {
    const { sandboxes } = await raildevGql<any>(`query($e: String!) { sandboxes(environmentId: $e, active: true, first: 200) { edges { node { id status createdAt region sourceSandboxId idleTimeoutMinutes volumes { mountPath } adminVmInfo { vcpuCount memoryBytes checkpointId } } } } }`, { e: env.id });
    const { sandboxCheckpoints } = await raildevGql<any>(`query($e: String!) { sandboxCheckpoints(environmentId: $e) { id key createdAt volumeMountPaths } }`, { e: env.id });
    environments.push({
      fixture: fixture.name,
      projectId: fixture.project,
      projectName: project.name,
      environmentId: env.id,
      environmentName: env.name,
      sandboxes: sandboxes.edges.map(({ node }: any) => ({ id: node.id, status: node.status, createdAt: node.createdAt, size: node.adminVmInfo ? { cpu: node.adminVmInfo.vcpuCount, memoryGB: Math.round(node.adminVmInfo.memoryBytes / 1e8) / 10 } : null, region: node.region, sourceSandboxId: node.sourceSandboxId, startedFromCheckpoint: node.adminVmInfo?.checkpointId ?? null, idleTimeoutMinutes: node.idleTimeoutMinutes, volumeMounts: node.volumes.map((volume: any) => volume.mountPath), ...(KNOWN[node.id] ?? unknown) })),
      templates: sandboxCheckpoints.map((row: any) => ({ name: row.key, id: row.id, createdAt: row.createdAt, volumeMountPaths: row.volumeMountPaths ?? [], built: /^[0-9a-f]{64}$/.test(row.key), automatic: AUTOMATIC.test(row.key), ...(KNOWN[row.key] ?? unknown) })),
    });
  }
}

const boxes = environments.flatMap(env => env.sandboxes.map((box: any) => `${box.id} (${env.projectName})`));
// Per project: its automatic templates. One is rlocal's by design; more than one means an old one was not replaced.
const strayTemplates: string[] = [];
const keptAutomatic: string[] = [];
for (const fixture of FIXTURES) {
  const mine = environments.filter(env => env.projectId === fixture.project);
  const all = mine.flatMap(env => env.templates.map((item: any) => ({ ...item, projectName: env.projectName })));
  const automatic = all.filter(item => item.automatic);
  for (const item of all) {
    if (item.automatic && automatic.length === 1) {
      item.stray = false;
      keptAutomatic.push(`${item.name} (${item.projectName})`);
    } else {
      item.stray = true;
      strayTemplates.push(`${item.name} (${item.projectName})${item.automatic ? `, one of ${automatic.length} automatic templates in this project` : ""}`);
    }
  }
  for (const env of mine) for (const item of env.templates) item.stray = !(item.automatic && automatic.length === 1);
}

const d4 = loadLedger().rows.find(row => row.id === "D4");
const local = (d4?.checks ?? [])
  .filter(check => check.kind === "command")
  .map(check => {
    const result = runCheck(check, { fast: false, now: new Date(), statusOf: () => "failing" });
    return { suite: "strays", name: `local: ${check.note ?? check.run}`, ok: result.result === "pass", detail: result.why };
  });
const checks = [
  { suite: "strays", name: "sandbox: no live sandbox is left in any fixture environment", ok: boxes.length === 0, detail: boxes.length ? `${boxes.length} live: ${boxes.join(", ")}` : `0 live in ${environments.length} environments` },
  { suite: "strays", name: "template: no saved template is left in any fixture environment, beyond the one automatic template rlocal keeps per project", ok: strayTemplates.length === 0, detail: `${strayTemplates.length ? `${strayTemplates.length} stray: ${strayTemplates.join(", ")}` : `0 stray in ${environments.length} environments`}${keptAutomatic.length ? `; kept by design: ${keptAutomatic.join(", ")}` : ""}` },
  ...local,
];
const passed = checks.filter(check => check.ok).length;
const report = {
  suite: "strays",
  startedAt,
  finishedAt: new Date().toISOString(),
  result: passed === checks.length ? "PASS" : "FAIL",
  passed,
  failed: checks.length - passed,
  total: checks.length,
  target: "raildev, read with src/raildev.ts's GraphQL helper; nothing is created or destroyed by this report",
  rule: "A live sandbox is a stray whoever owns it. A project's single automatic template (auto-<project>-<hash>) is rlocal's by design and is not; a second automatic template in the same project, or any other template, is.",
  checks,
  environments,
  destroyed: JSON.parse(process.env.STRAYS_DESTROYED ?? "[]"),
  notes: JSON.parse(process.env.STRAYS_NOTES ?? "[]"),
};
writeFileSync(join(ROOT, "test", "reports", "strays.json"), `${JSON.stringify(report, null, 1)}\n`);
for (const check of checks) console.log(check.ok ? "ok  " : "FAIL", check.name, "::", check.detail.slice(0, 260));
console.log(report.result, `${passed}/${checks.length}`);
process.exit(passed === checks.length ? 0 : 1);
