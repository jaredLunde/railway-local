import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO, RLOCAL } from "./harness/lib.ts";

// node test/prove.ts [--only macos,linux,sandbox,internet,unit]
//
// Runs every suite on every target and collects one report per target in
// test/reports/:
//
//   unit      offline tests of the planner, on this machine
//   macos     demo + scenarios + conformance, on this machine's Docker
//   linux     demo + scenarios, in a throwaway Docker-in-Docker container
//             with a stock daemon and no images
//   sandbox   demo + scenarios, inside a Railway sandbox (the runner itself
//             is uploaded and executed there)
//   internet  the demo in that sandbox, exercised from this machine over
//             public HTTPS, including a real browser
//
// The sandbox steps create a sandbox in the Railway project this directory is
// linked to, and leave it running so its URLs can be opened.

const REPORTS = join(REPO, "test", "reports");
const NODE = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const only = (() => {
  const index = process.argv.indexOf("--only");
  return index >= 0 ? process.argv[index + 1]!.split(",") : undefined;
})();
const wanted = (name: string) => !only || only.includes(name);
// See test/harness/conformance.ts: a stale `$_` breaks the CLI's evaluation.
const { _: _stale, ...ENV } = process.env;

mkdirSync(REPORTS, { recursive: true });

function run(label: string, command: string, args: string[], options: { cwd?: string; input?: Buffer } = {}): { status: number; out: string; seconds: number } {
  const started = performance.now();
  const result = spawnSync(command, args, { cwd: options.cwd ?? REPO, input: options.input, env: { ...ENV, NO_COLOR: "1" }, maxBuffer: 256 * 1024 * 1024 });
  const out = `${result.stdout?.toString() ?? ""}${result.stderr?.toString() ?? ""}`;
  const seconds = (performance.now() - started) / 1000;
  writeFileSync(join(REPORTS, `${label}.log`), out);
  return { status: result.status ?? 1, out, seconds };
}

function archive(): Buffer {
  const result = spawnSync("tar", ["-czf", "-", "--exclude", "node_modules", "--exclude", ".git", "--exclude", ".railway/local", "--exclude", "./test/.tmp", "--exclude", "./test/reports", "--exclude", "./docs", "-C", REPO, "."], {
    maxBuffer: 512 * 1024 * 1024,
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  if (result.status !== 0) throw new Error(`tar failed: ${result.stderr}`);
  return result.stdout;
}

interface Summary {
  target: string;
  passed: number;
  failed: number;
  seconds: number;
  note: string;
}
const summary: Summary[] = [];

function collect(target: string, seconds: number, note: string): void {
  const file = join(REPORTS, `${target}.json`);
  if (!existsSync(file)) {
    summary.push({ target, passed: 0, failed: 1, seconds, note: `no report produced (see test/reports/${target}.log)` });
    return;
  }
  const report = JSON.parse(readFileSync(file, "utf8")) as { passed: number; failed: number };
  summary.push({ target, passed: report.passed, failed: report.failed, seconds, note });
}

const INNER = `node ${NODE.join(" ")} test/run.ts`;

if (wanted("unit")) {
  console.log("unit: offline tests");
  const unit = run("unit", process.execPath, [...NODE, "--test", "--test-reporter=spec", ...["plan.test.ts"].map(name => join("test", name))]);
  const passed = Number(unit.out.match(/ℹ pass (\d+)/)?.[1] ?? 0);
  const failed = Number(unit.out.match(/ℹ fail (\d+)/)?.[1] ?? 1);
  writeFileSync(join(REPORTS, "unit.json"), `${JSON.stringify({ target: "unit", passed, failed, startedAt: new Date().toISOString() }, null, 2)}\n`);
  summary.push({ target: "unit", passed, failed, seconds: unit.seconds, note: "node --test, no Docker, no network" });
}

if (wanted("macos")) {
  console.log("macos: demo, scenarios and conformance on this machine");
  const local = run("macos", process.execPath, [...NODE, "test/run.ts", "--name", "macos", "--suite", "demo,scenarios,conformance"]);
  collect("macos", local.seconds, "this machine's Docker");
}

if (wanted("linux")) {
  console.log("linux: demo and scenarios in a clean Docker-in-Docker container");
  const name = "rlocal-proof-linux";
  spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  const started = spawnSync("docker", ["run", "-d", "--privileged", "--name", name, "docker:28-dind"], { encoding: "utf8" });
  if (started.status !== 0) {
    summary.push({ target: "linux", passed: 0, failed: 1, seconds: 0, note: `could not start the container: ${started.stderr.trim()}` });
  } else {
    // Wait for the inner daemon, then install the one thing rlocal needs
    // besides Docker: Node.
    run("linux-setup", "docker", ["exec", name, "sh", "-c", "for i in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 1; done; apk add --no-cache nodejs npm git >/dev/null 2>&1; mkdir -p /work; node --version"]);
    run("linux-upload", "docker", ["exec", "-i", name, "sh", "-c", "tar -xzf - -C /work && cd /work && npm install --no-audit --no-fund --silent"], { input: archive() });
    const inner = run("linux", "docker", ["exec", name, "sh", "-c", `cd /work && ${INNER} --name linux --suite demo,scenarios`]);
    const report = spawnSync("docker", ["exec", name, "cat", "/work/test/reports/linux.json"], { encoding: "utf8" });
    if (report.status === 0) writeFileSync(join(REPORTS, "linux.json"), report.stdout);
    collect("linux", inner.seconds, "docker:28-dind, stock daemon, no images, Node from apk");
    spawnSync("docker", ["rm", "-f", "-v", name], { stdio: "ignore" });
  }
}

let sandboxId: string | undefined;
if (wanted("sandbox") || wanted("internet")) {
  console.log("sandbox: bringing the demo up in a Railway sandbox");
  const up = run("sandbox-up", RLOCAL, ["sandbox", "up"], { cwd: join(REPO, "demo") });
  try {
    sandboxId = (JSON.parse(readFileSync(join(REPO, "demo", ".railway", "local", "sandbox.json"), "utf8")) as { id: string }).id;
  } catch {}
  if (up.status !== 0 || !sandboxId) {
    summary.push({ target: "sandbox", passed: 0, failed: 1, seconds: up.seconds, note: "rlocal sandbox up failed (see test/reports/sandbox-up.log)" });
    sandboxId = undefined;
  }
}

if (wanted("sandbox") && sandboxId) {
  console.log("sandbox: demo and scenarios, run inside the sandbox");
  const exec = (label: string, command: string, input?: Buffer) => run(label, "railway", ["sandbox", "exec", "--id", sandboxId!, "--", command], { cwd: join(REPO, "demo"), ...(input ? { input } : {}) });
  exec("sandbox-upload", "rm -rf /opt/rlocal-proof && mkdir -p /opt/rlocal-proof && tar -xzf - -C /opt/rlocal-proof && cd /opt/rlocal-proof && npm install --no-audit --no-fund --silent", archive());
  const inner = exec("sandbox", `cd /opt/rlocal-proof && ${INNER} --name sandbox --suite demo,scenarios`);
  const report = exec("sandbox-report", "cat /opt/rlocal-proof/test/reports/sandbox.json");
  // The CLI prints a warning around the command's output; keep the JSON only.
  const start = report.out.indexOf("{");
  const end = report.out.lastIndexOf("}");
  if (report.status === 0 && start >= 0 && end > start) writeFileSync(join(REPORTS, "sandbox.json"), `${report.out.slice(start, end + 1)}\n`);
  collect("sandbox", inner.seconds, `Railway sandbox ${sandboxId}`);
}

if (wanted("internet") && sandboxId) {
  console.log("internet: the sandbox's public URLs, from this machine");
  const outer = run("internet", process.execPath, [...NODE, "test/run.ts", "--name", "internet", "--suite", "internet"]);
  collect("internet", outer.seconds, `public HTTPS to sandbox ${sandboxId}`);
}

console.log("");
for (const row of summary) {
  console.log(`  ${row.failed ? "✗" : "✓"}  ${row.target.padEnd(9)} ${String(row.passed).padStart(3)} passed  ${String(row.failed).padStart(2)} failed  ${row.seconds.toFixed(0).padStart(4)}s  ${row.note}`);
}
const failed = summary.reduce((sum, row) => sum + row.failed, 0);
const passed = summary.reduce((sum, row) => sum + row.passed, 0);
// With --only, keep the other targets' rows from the previous run.
let previous: Summary[] = [];
try {
  previous = (JSON.parse(readFileSync(join(REPORTS, "summary.json"), "utf8")) as { targets: Summary[] }).targets;
} catch {}
const merged = [...previous.filter(row => !summary.some(current => current.target === row.target)), ...summary];
writeFileSync(join(REPORTS, "summary.json"), `${JSON.stringify({ finishedAt: new Date().toISOString(), targets: merged }, null, 2)}\n`);
console.log(`\n${failed ? `${failed} checks FAILED` : `${passed} checks passed on ${summary.length} targets`}`);
process.exit(failed ? 1 : 0);
