import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { REPO, REPORTS } from "./lib.ts";
import type { Check } from "./lib.ts";

// The ladder as data: which suites exist, how each is run exactly as its
// owner documented it, and which of a suite's checks stand behind which rung.
// The rungs' claims are NOT here: they are read from docs/ubersandbox-scope.md.
//
// To wire a suite that lands later: add it to SUITES (or just let its report
// appear at the path a suite here already names), and point a rung part at it.

export const MONOREPO = process.env.LADDER_MONOREPO ?? process.env.RLOCAL_RAILDEV_ROOT ?? join(homedir(), "Code", "monorepo");
const NODE = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];

export interface Invocation {
  /** What a person would type; never contains a credential or an email. */
  display: string;
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Set when something the command needs is absent; the suite is then not-run, with this as the reason. */
  missing?: string;
}

export interface Suite {
  id: string;
  title: string;
  /** Files that hold the suite; if none exists the suite is not-built. */
  suiteFiles: string[];
  /** "json": the suite writes its own report. "log": it prints PASS/FAIL lines, captured to `report`. "status": it prints one JSON object { healthy, checks: { name: observed } }, captured to `report`. */
  kind: "json" | "log" | "status";
  /** Candidate report paths; the first that exists is read. For "log" the first is written. */
  reports: string[];
  /** Starts sandboxes, VMs or an agent thread: skipped by --skip-slow. */
  slow: boolean;
  /** Re-run once when it exits non-zero (other agents restart raildev services under it). */
  retry: boolean;
  timeoutMs: number;
  invocation: (() => Invocation) | null;
  /** For a suite the ladder only ingests: how a person runs it. */
  manual?: string;
}

const email = () => process.env.RAILDEV_VALIDATION_USER_EMAIL?.trim() ?? "";

/** `raildev run_cmd --service backboard env … pnpm tsx scripts/raildev/run-live.ts <kind>`, from the monorepo root. */
const runLive = (kind: string) => (): Invocation => ({
  display: `cd ${tilde(MONOREPO)} && raildev run_cmd --service backboard env NODE_ENV=development RAILDEV_VALIDATION_USER_EMAIL=<dev user> pnpm tsx scripts/raildev/run-live.ts ${kind}`,
  command: "raildev",
  args: ["run_cmd", "--service", "backboard", "env", "NODE_ENV=development", `RAILDEV_VALIDATION_USER_EMAIL=${email()}`, "pnpm", "tsx", "scripts/raildev/run-live.ts", kind],
  cwd: MONOREPO,
  missing: email() ? undefined : "set RAILDEV_VALIDATION_USER_EMAIL to your raildev development user's email",
});

const tilde = (path: string) => path.replace(homedir(), "~");

export const SUITES: Suite[] = [
  {
    id: "prod-fixture",
    title: "Prod fixture: the production-like launchpad project on raildev, with seeded Postgres rows",
    suiteFiles: [join(REPO, "test/fixtures/raildev-prod.ts")],
    kind: "status",
    reports: [join(REPORTS, "ladder-1-prod-fixture.log")],
    slow: false,
    retry: true,
    timeoutMs: 10 * 60_000,
    invocation: () => ({
      display: `RLOCAL_RAILDEV_ROOT=${tilde(MONOREPO)} node ${NODE.join(" ")} test/fixtures/raildev-prod.ts status`,
      command: process.execPath,
      args: [...NODE, "test/fixtures/raildev-prod.ts", "status"],
      cwd: REPO,
      env: process.env.RLOCAL_RAILDEV_TOKEN ? {} : { RLOCAL_RAILDEV_ROOT: MONOREPO },
      missing: existsSync(join(REPO, "test/fixtures/raildev-prod.json")) ? undefined : "no fixture recorded at test/fixtures/raildev-prod.json: run `test/fixtures/raildev-prod.ts create` first",
    }),
  },
  {
    id: "sandbox",
    title: "Backboard live validator: factory-VM sandboxes on raildev",
    suiteFiles: [join(MONOREPO, "packages/backboard/scripts/sandbox/live-validate-factory-sandbox.ts")],
    kind: "log",
    reports: [join(REPORTS, "ladder-0-sandbox.log")],
    slow: true,
    retry: true,
    timeoutMs: 30 * 60_000,
    invocation: runLive("sandbox"),
  },
  {
    id: "sandbox-volumes",
    title: "Backboard live validator: sandbox volumes (RBS forks through sandboxCreate)",
    suiteFiles: [join(MONOREPO, "packages/backboard/scripts/sandbox/live-validate-sandbox-volumes.ts")],
    kind: "log",
    reports: [join(REPORTS, "ladder-2-sandbox-volumes.log")],
    slow: true,
    retry: true,
    timeoutMs: 40 * 60_000,
    invocation: runLive("sandbox-volumes"),
  },
  {
    id: "factoryvm-volumes",
    title: "Orchestrator e2e: a factory VM with two RBS volumes, forked while attached",
    suiteFiles: [join(MONOREPO, "packages/orchestrator/tests/factoryvm-volumes-e2e/main.go")],
    kind: "log",
    reports: [join(REPORTS, "ladder-2-factoryvm-volumes.log")],
    slow: true,
    retry: true,
    timeoutMs: 40 * 60_000,
    invocation: () => {
      const image = process.env.LADDER_FACTORYVM_IMAGE ?? "";
      const stacker = process.env.LADDER_FACTORYVM_STACKER ?? "";
      const region = process.env.LADDER_FACTORYVM_REGION ?? "us-east4";
      const other = process.env.LADDER_FACTORYVM_OTHER_REGION ?? "us-west1";
      return {
        display: `cd ${tilde(MONOREPO)}/packages/orchestrator && go run ./tests/factoryvm-volumes-e2e -image <SANDBOX_PACKSTORE_BASE_IMAGE> -region ${region} -stacker ${stacker || "<raildev stacker of that region>"} -other-region ${other}`,
        command: "go",
        args: ["run", "./tests/factoryvm-volumes-e2e", "-image", image, "-region", region, "-stacker", stacker, "-other-region", other],
        cwd: join(MONOREPO, "packages", "orchestrator"),
        missing: image && stacker ? undefined : "set LADDER_FACTORYVM_IMAGE (the orchestrator's SANDBOX_PACKSTORE_BASE_IMAGE) and LADDER_FACTORYVM_STACKER (the raildev stacker VM of the region)",
      };
    },
  },
  {
    id: "raildev",
    title: "rlocal harness: a slice inside a raildev sandbox",
    suiteFiles: [join(REPO, "test/harness/raildev.ts")],
    kind: "json",
    reports: [join(REPORTS, "raildev.json")],
    slow: true,
    retry: false,
    timeoutMs: 45 * 60_000,
    invocation: () => ({
      display: `RLOCAL_RAILDEV_ROOT=${tilde(MONOREPO)} node ${NODE.join(" ")} test/run.ts --name raildev --suite raildev`,
      command: process.execPath,
      args: [...NODE, "test/run.ts", "--name", "raildev", "--suite", "raildev"],
      cwd: REPO,
      env: { RLOCAL_RAILDEV_ROOT: MONOREPO },
      missing: existsSync(MONOREPO) ? undefined : `no monorepo checkout at ${tilde(MONOREPO)} (LADDER_MONOREPO)`,
    }),
  },
  {
    id: "t3-uber",
    title: "T3 harness: a real T3 Code thread drives the MCP server",
    suiteFiles: [join(REPO, "test/t3/uber.ts")],
    kind: "json",
    reports: [join(REPORTS, "t3-uber.json")],
    slow: true,
    retry: false,
    timeoutMs: 20 * 60_000,
    invocation: () => ({
      display: `node ${NODE.join(" ")} test/t3/uber.ts`,
      command: process.execPath,
      args: [...NODE, "test/t3/uber.ts"],
      cwd: REPO,
    }),
  },
  {
    // test/sidecar/proof.mjs drives the panel against a sandbox that is already up (P, E, SBX, CANVAS and
    // RAILDEV_TOKEN in the environment), so the ladder cannot start it from nothing: it ingests its report.
    id: "sidecar",
    title: "Sidecar proof: the dashboard panel follows a live rlocal stack in a raildev sandbox",
    suiteFiles: [join(REPO, "test/sidecar/proof.mjs")],
    kind: "json",
    reports: [join(REPORTS, "sidecar-live.json"), join(REPORTS, "sidecar.json")],
    slow: true,
    retry: false,
    timeoutMs: 20 * 60_000,
    invocation: null,
    manual: "P=<project> E=<environment> SBX=<sandbox id> CANVAS=<the feed's domain> RAILDEV_TOKEN=<token> node test/sidecar/proof.mjs   # against a sandbox where `rlocal sandbox up --target raildev` is running",
  },
  {
    // Rung 8, the story: a change that passes on an empty database and fails on production's data,
    // caught in one sandbox on a fork of the real volume and settled by three forks run at once.
    id: "story",
    title: "The story at API level (no LLM), on the real Launchpad app: one sandbox on forks of production's db and cache volumes, the app running in it, forked three times, a candidate fix in each",
    suiteFiles: [join(REPO, "test/story/run.ts")],
    kind: "json",
    reports: [join(REPORTS, "story.json")],
    slow: true,
    retry: false,
    timeoutMs: 30 * 60_000,
    invocation: () => ({
      display: `RLOCAL_RAILDEV_ROOT=${tilde(MONOREPO)} node ${NODE.join(" ")} test/story/run.ts`,
      command: process.execPath,
      args: [...NODE, "test/story/run.ts"],
      cwd: REPO,
      env: process.env.RLOCAL_RAILDEV_TOKEN ? {} : { RLOCAL_RAILDEV_ROOT: MONOREPO },
      missing: existsSync(join(REPO, "test/fixtures/raildev-launchpad-app.json")) ? undefined : "no fixture recorded at test/fixtures/raildev-launchpad-app.json: run `test/fixtures/raildev-launchpad-app.ts create` first",
    }),
  },
  {
    // The same story driven by a real T3 Code thread. It bills agent turns, so the ladder only ingests its report.
    id: "story-t3",
    title: "The story at T3 level: a real T3 Code thread, given the prompts in docs/story.md, drives it through the MCP server",
    suiteFiles: [join(REPO, "test/story/t3.ts")],
    kind: "json",
    reports: [join(REPORTS, "story-t3.json")],
    slow: true,
    retry: false,
    timeoutMs: 60 * 60_000,
    invocation: null,
    manual: `node ${NODE.join(" ")} test/story/t3.ts   # up to 4 T3 threads on Haiku, billed to this machine's Claude Code login`,
  },
  {
    // Massively parallel verification (storyboard S9): one sandbox on a fork of production's db, forked n times at once,
    // a different candidate migration in each fork, the acceptable ones ranked, one kept.
    id: "parallel-sweep",
    title: "The sweep at API level (no LLM): n forks of one sandbox on production's data made at once, one candidate migration per fork run at the same time, the winner kept and the rest destroyed",
    suiteFiles: [join(REPO, "test/parallel/sweep.ts")],
    kind: "json",
    reports: [join(REPORTS, "parallel-sweep.json")],
    slow: true,
    retry: false,
    timeoutMs: 30 * 60_000,
    invocation: () => ({
      display: `RLOCAL_RAILDEV_ROOT=${tilde(MONOREPO)} node ${NODE.join(" ")} test/parallel/sweep.ts`,
      command: process.execPath,
      args: [...NODE, "test/parallel/sweep.ts"],
      cwd: REPO,
      env: process.env.RLOCAL_RAILDEV_TOKEN ? {} : { RLOCAL_RAILDEV_ROOT: MONOREPO },
      missing: existsSync(join(REPO, "test/fixtures/raildev-launchpad-app.json")) ? undefined : "no fixture recorded at test/fixtures/raildev-launchpad-app.json: run `test/fixtures/raildev-launchpad-app.ts create` first",
    }),
  },
  {
    // How many forks one sandbox takes at once on this stack. It fills the fixture's stacker, so the ladder only ingests its report.
    id: "parallel-ceiling",
    title: "The fork ceiling, measured: n concurrent fork requests of one sandbox on production's data, n = 1 to the first limit, with Postgres answering on every fork",
    suiteFiles: [join(REPO, "test/parallel/ceiling.ts")],
    kind: "json",
    reports: [join(REPORTS, "parallel-ceiling.json")],
    slow: true,
    retry: false,
    timeoutMs: 60 * 60_000,
    invocation: null,
    manual: `node ${NODE.join(" ")} test/parallel/ceiling.ts   # up to 17 sandboxes at once on the fixture's stacker; ask before running beside other agents`,
  },
  {
    // The n-way tools themselves (fork fan-out, sweep, keep one), driven as an agent drives them with no model in the loop. Ingest only: it makes sandboxes on the shared stacker.
    id: "parallel-mcp",
    title: "The MCP tools for n-way work, no model: fork ×n in one call, a start sent to a fork mid-bring-up attaches, a fork started again stays on its data, one sweep with a measurement, keep one",
    suiteFiles: [join(REPO, "test/parallel/mcp.ts")],
    kind: "json",
    reports: [join(REPORTS, "parallel-mcp.json")],
    slow: true,
    retry: false,
    timeoutMs: 40 * 60_000,
    invocation: null,
    manual: `node ${NODE.join(" ")} test/parallel/mcp.ts --n 3   # 5 small sandboxes on the fixture's stacker for 10 to 15 minutes; holds a functional slot`,
  },
  {
    // The sweep asked for in plain words in a real T3 Code thread. It bills agent turns, so the ladder only ingests its report.
    id: "parallel-t3",
    title: "The sweep at T3 level: a real T3 Code thread, asked in plain words to try every candidate on production's data at the same time, drives it through the MCP server",
    suiteFiles: [join(REPO, "test/parallel/t3.ts")],
    kind: "json",
    reports: [join(REPORTS, "parallel-t3.json")],
    slow: true,
    retry: false,
    timeoutMs: 90 * 60_000,
    invocation: null,
    manual: `node ${NODE.join(" ")} test/parallel/t3.ts --n 8   # up to 2 T3 threads on Haiku, billed to this machine's Claude Code login`,
  },
  {
    // Storyboard S1 as one real T3 Code thread on the real app. It bills agent turns, so the ladder only ingests its report.
    id: "loop-iterate",
    title: "Dev loop S1, Iterate: a real T3 Code thread builds a feature (pinned posts) in a sandbox's workspace, on a fork of production's db volume",
    suiteFiles: [join(REPO, "test/loops/iterate.ts")],
    kind: "json",
    reports: [join(REPORTS, "loop-iterate.json")],
    slow: true,
    retry: false,
    timeoutMs: 90 * 60_000,
    invocation: null,
    manual: `node ${NODE.join(" ")} test/loops/iterate.ts   # up to 2 T3 threads on Haiku, billed to this machine's Claude Code login`,
  },
  {
    // Storyboard S3 as one real T3 Code thread on the real app. Ingested only, as above.
    id: "loop-build",
    title: "Dev loop S3, Build: a real T3 Code thread is handed a branch that fails to build and then crashes on start in a sandbox, reads each failure, fixes it and ends green",
    suiteFiles: [join(REPO, "test/loops/build.ts")],
    kind: "json",
    reports: [join(REPORTS, "loop-build.json")],
    slow: true,
    retry: false,
    timeoutMs: 60 * 60_000,
    invocation: null,
    manual: `node ${NODE.join(" ")} test/loops/build.ts   # up to 2 T3 threads on Haiku, billed to this machine's Claude Code login`,
  },
  {
    // Storyboard S5 as one real T3 Code thread on the real app. Ingested only, as above.
    id: "loop-debug",
    title: "Dev loop S5, Debug: a real T3 Code thread is handed a bug report that seed data cannot reproduce, reproduces it in a sandbox on a fork of production's db volume, fixes it in the sandbox's workspace and sees it pass on the fork",
    suiteFiles: [join(REPO, "test/loops/debug.ts")],
    kind: "json",
    reports: [join(REPORTS, "loop-debug.json")],
    slow: true,
    retry: false,
    timeoutMs: 60 * 60_000,
    invocation: null,
    manual: `node ${NODE.join(" ")} test/loops/debug.ts   # up to 2 T3 threads on Haiku, billed to this machine's Claude Code login`,
  },
  {
    // Storyboard S7 at the API level (no LLM): a sandbox with a migration applied on forked data is saved as a template,
    // destroyed, and two sandboxes are started from the template at once. Ingested only: it creates sandboxes on a small stacker.
    id: "template",
    title: "Template S7: a sandbox on a fork of production's db, with a migration applied, is saved as a named template; two sandboxes start from it at once, each on its own fork, with nothing rebuilt",
    suiteFiles: [join(REPO, "test/harness/template.ts"), join(REPO, "test/harness/review.ts")],
    kind: "json",
    reports: [join(REPORTS, "template.json")],
    slow: true,
    retry: false,
    timeoutMs: 60 * 60_000,
    invocation: null,
    manual: `node ${NODE.join(" ")} test/harness/template.ts   # no LLM; up to 3 sandboxes at a time and one template, all removed`,
  },
  {
    // "Production is never written", at the network (no LLM): one sandbox in the production fixture's environment, an api-only
    // slice with db forked and then left out; production's private names and addresses are tried from the machine and from the
    // slice's containers. Ingested only: it creates a sandbox on a small stacker.
    id: "isolation",
    title: "Isolation: a sandbox made in an environment cannot reach that environment. Production's private names do not resolve in the slice, its private addresses refuse connections from the machine and the containers, a service left out fails closed, and the fixture is unchanged",
    suiteFiles: [join(REPO, "test/harness/isolation.ts"), join(REPO, "src/isolation.ts")],
    kind: "json",
    reports: [join(REPORTS, "isolation.json")],
    slow: true,
    retry: false,
    timeoutMs: 40 * 60_000,
    invocation: null,
    manual: `node ${NODE.join(" ")} test/harness/isolation.ts   # no LLM; one sandbox (2 vCPU / 4 GB), destroyed at the end`,
  },
  {
    // Storyboard S6: the dashboard's panel for the sandbox the template harness leaves (an edit made in its workspace), as a reviewer sees it.
    id: "review",
    title: "Review S6: a reviewer opens the dashboard's sidecar panel for the author's sandbox and sees the running preview, the changes against the base, the checks and the fork tree, with no checkout",
    suiteFiles: [join(REPO, "test/harness/review.ts")],
    kind: "json",
    reports: [join(REPORTS, "review.json")],
    slow: true,
    retry: false,
    timeoutMs: 60 * 60_000,
    invocation: null,
    manual: `node ${NODE.join(" ")} test/harness/template.ts   # the review runs on the sandbox it leaves; or test/harness/review.ts --project <checkout with a live sandbox>`,
  },
  {
    // Storyboard S7 as two real T3 Code threads on the real app. Ingested only, as above.
    id: "loop-template",
    title: "Dev loop S7, Template: one real T3 Code thread gets the slice running on production's data, applies a migration and saves it; a NEW thread asked to pick up where the person left off starts from that template",
    suiteFiles: [join(REPO, "test/loops/template.ts")],
    kind: "json",
    reports: [join(REPORTS, "loop-template.json")],
    slow: true,
    retry: false,
    timeoutMs: 90 * 60_000,
    invocation: null,
    manual: `node ${NODE.join(" ")} test/loops/template.ts   # 2 T3 threads (3 at most) on Haiku, billed to this machine's Claude Code login`,
  },
  {
    // Rungs 3 to 6 from one real T3 Code thread on raildev (toy fixture). It bills agent turns, so the ladder only ingests its report.
    id: "t3-sandbox",
    title: "T3 harness on raildev: one real T3 Code thread brings the api slice up in a sandbox on a fork of the fixture's db volume, makes an edit in the sandbox's workspace, and forks the sandbox twice",
    suiteFiles: [join(REPO, "test/t3/sandbox.ts")],
    kind: "json",
    reports: [join(REPORTS, "t3-sandbox.json")],
    slow: true,
    retry: false,
    timeoutMs: 40 * 60_000,
    invocation: null,
    manual: `T3_RECORD=0 node ${NODE.join(" ")} test/t3/sandbox.ts   # one T3 thread on Haiku (two at most), billed to this machine's Claude Code login`,
  },
  {
    // Sidecar v2 and v4 drive the dashboard's panel in the monorepo's frontend against live sandboxes; ingested only, like the first sidecar proof.
    id: "sidecar-v2",
    title: "Sidecar v2: the panel for a sandbox on forked volumes: lineage, fork tree, first bring-up, changes, entry points, and every state from fixtures",
    suiteFiles: [join(REPO, "test/sidecar/v2.mjs")],
    kind: "json",
    reports: [join(REPORTS, "sidecar-v2.json")],
    slow: true,
    retry: false,
    timeoutMs: 40 * 60_000,
    invocation: null,
    manual: "node test/sidecar/v2.mjs   # against the raildev dashboard and a sandbox in the fixture's environment",
  },
  {
    id: "sidecar-v4",
    title: "Sidecar v4: the panel on a real sandbox of the real app: the preview never shows a blank frame, lineage of a sandbox started from a template, build and deploy times",
    suiteFiles: [join(REPO, "test/sidecar/v4.ts")],
    kind: "json",
    reports: [join(REPORTS, "sidecar-v4.json")],
    slow: true,
    retry: false,
    timeoutMs: 40 * 60_000,
    invocation: null,
    manual: `node ${NODE.join(" ")} test/sidecar/v4.ts   # no LLM; sandboxes in the real app's environment, removed at the end`,
  },
  {
    // Storyboard S4. It pushes commits to the ship copy of the real app and lets Railway deploy them; the ladder never starts it.
    id: "ship",
    title: "Ship S4: a merge reaches production through Railway's own machinery: the IaC change and the kept migration are applied, production's canvas and data show it, a failing change is not shipped",
    suiteFiles: [join(REPO, "test/harness/ship.ts")],
    kind: "json",
    reports: [join(REPORTS, "ship.json")],
    slow: true,
    retry: false,
    timeoutMs: 60 * 60_000,
    invocation: null,
    manual: `node ${NODE.join(" ")} test/harness/ship.ts   # no LLM; changes the ship copy of the app on raildev`,
  },
  {
    // Storyboard S8 at the command line (no LLM), local Docker.
    id: "no-iac",
    title: "No IaC S8, command line: a linked environment with no IaC file runs with one command, in local Docker",
    suiteFiles: [join(REPO, "test/harness/no-iac.ts")],
    kind: "json",
    reports: [join(REPORTS, "no-iac.json")],
    slow: true,
    retry: false,
    timeoutMs: 30 * 60_000,
    invocation: null,
    manual: `node ${NODE.join(" ")} test/harness/no-iac.ts   # no LLM; local Docker`,
  },
  {
    // Storyboard S8 as a real T3 Code thread. Ingested only: it bills agent turns.
    id: "no-iac-t3",
    title: "No IaC S8, T3 level: a real T3 Code thread in a checkout with no IaC file gets the linked environment running in local Docker",
    suiteFiles: [join(REPO, "test/harness/no-iac-t3.ts")],
    kind: "json",
    reports: [join(REPORTS, "no-iac-t3.json")],
    slow: true,
    retry: false,
    timeoutMs: 30 * 60_000,
    invocation: null,
    manual: `T3_RECORD=0 node ${NODE.join(" ")} test/harness/no-iac-t3.ts   # one T3 thread on Haiku, billed to this machine's Claude Code login`,
  },
];

export interface Part {
  /** What this part of the rung's claim covers, and at which layer. */
  title: string;
  suite: string;
  /** Which of the suite's checks stand behind this part; all of them when absent. */
  pick?: (check: Check) => boolean;
  /** Shown when the suite has nothing for this part yet. */
  absent?: string;
}

export interface RungSpec {
  id: number;
  parts: Part[];
  /** Screenshots that show this rung, beyond those a suite's report names. Globs over docs/shots. */
  shots: RegExp[];
}

const group = (pattern: RegExp) => (check: Check) => pattern.test(check.group);

export const RUNGS: RungSpec[] = [
  { id: 0, parts: [{ title: "Create, exec, checkpoint, restore, fork and destroy a sandbox through Backboard", suite: "sandbox" }], shots: [] },
  {
    id: 1,
    parts: [{ title: "The production-like fixture is healthy: its services are deployed, its volumes are RBS and READY, and its seeded Postgres rows match the recorded counts and checksums", suite: "prod-fixture" }],
    shots: [],
  },
  {
    id: 2,
    parts: [
      { title: "Through sandboxCreate: two forked volumes mounted read-write; bad volume ids and paths refused", suite: "sandbox-volumes", pick: group(/^fixture|^\(1\)|^\(7\)/i) },
      { title: "At the orchestrator: a sandbox-shaped VM boots with two RBS volumes, forks them while attached, restarts with them", suite: "factoryvm-volumes" },
    ],
    shots: [],
  },
  {
    id: 3,
    parts: [
      { title: "rlocal brings the api slice up inside a raildev sandbox and it answers over the sandbox's HTTPS domain", suite: "raildev", pick: check => !/fork|volume mount|forked/i.test(check.group) },
      {
        title: "The slice runs on the forked volume's data: db's data directory is the fork mounted in the sandbox, the source's rows are readable there, the api logs in to it and answers over HTTPS (from a real T3 thread)",
        suite: "t3-sandbox",
        pick: group(/^(sandbox|https|data)$/),
        absent: "no T3-level run against a raildev sandbox has left a report",
      },
    ],
    shots: [],
  },
  {
    id: 4,
    parts: [
      { title: "The sources' markers are readable in the sandbox; sandbox writes are absent at the source", suite: "sandbox-volumes", pick: group(/^\(2\)|^\(3\)/) },
      {
        title: "With rlocal's slice on the fork, from a real T3 thread: the seeded rows are read in the sandbox; a new table and deleted orders there are absent from the source; the fixture's own check passes afterwards",
        suite: "t3-sandbox",
        pick: check => /^data: (the source's rows|writes in the sandbox)|^cleanup: the fixture project is untouched|^fixture: its own check/.test(check.name),
        absent: "no T3-level run against a raildev sandbox has left a report",
      },
    ],
    shots: [],
  },
  {
    id: 5,
    parts: [
      { title: "A sandbox fork carries both volumes, then diverges both ways; destroy removes the forks and the source stays", suite: "sandbox-volumes", pick: group(/^\(4\)|^\(5\)|^\(6\)|fork cap/) },
      {
        title: "Asked for in plain words in a real T3 thread, n = 2: each fork has the base's rows and writes, then they diverge both ways; the source still holds what was seeded",
        suite: "t3-sandbox",
        pick: check => /^(forks|fork (?!tree\b)[\w-]+)$/.test(check.group) || /^two forks are recorded/.test(check.name),
        absent: "no T3-level run against a raildev sandbox has left a report",
      },
    ],
    shots: [],
  },
  {
    id: 6,
    parts: [
      { title: "A real T3 Code thread brings up a slice through mcp/server.ts and the app views render in its UI (local Docker)", suite: "t3-uber", pick: check => !/raildev|forked volume/i.test(`${check.group} ${check.name}`) },
      {
        title: "A real T3 Code thread, against a raildev sandbox on forked data, including an edit made in the sandbox's workspace and two forks; the bring-up, verification and fork-tree views render in its UI",
        suite: "t3-sandbox",
        absent: "no T3-level run against a raildev sandbox has left a report",
      },
    ],
    shots: [/^t3-/],
  },
  {
    id: 7,
    parts: [
      { title: "The panel draws the stack rlocal is running in a raildev sandbox from its live state feed: architecture, preview and terminal, followed without a reload", suite: "sidecar" },
      { title: "v2, with forked volumes: lineage, the fork tree, the first bring-up, changes against the base and entry points, on a live sandbox; every state from fixtures", suite: "sidecar-v2", absent: "no v2 run has left a report" },
      { title: "v4, on the real app: the preview never shows a blank frame, a sandbox started from a template shows its lineage, per-service build and deploy times", suite: "sidecar-v4", absent: "no v4 run has left a report" },
    ],
    shots: [/^sidecar-live/],
  },
  {
    id: 8,
    parts: [
      { title: "At API level, no LLM, on the real Launchpad app: the change passes on a developer's database and fails on a fork of production's; the app itself runs in the sandbox on production's data; three forks of that sandbox each run a different fix at once; exactly one is acceptable; the forks diverge and production's checksums do not move; everything created is destroyed", suite: "story" },
      { title: "The same story driven by a real T3 Code thread from the prompts in docs/story.md, asserted from the transcript and through the API", suite: "story-t3", absent: "no T3-level run of the story has left a report" },
      { title: "Fanned out: n forks of one sandbox on production's data made at once, a different candidate migration in each, ranked, one kept (API level)", suite: "parallel-sweep", absent: "no sweep run has left a report" },
      { title: "How many forks at once this stack takes, and what stops it", suite: "parallel-ceiling", absent: "no ceiling run has left a report" },
      { title: "The tools an agent fans out with (fork ×n, sweep, keep one), each checked against the sandboxes themselves", suite: "parallel-mcp", absent: "no run of the n-way tools has left a report" },
      { title: "The same sweep asked for in plain words in a real T3 Code thread", suite: "parallel-t3", absent: "no T3-level run of the sweep has left a report" },
    ],
    shots: [/^story-/, /^parallel-/],
  },
];

/**
 * The storyboards (tracker section N) and the isolation proof (section Q): full jobs, each backed by one or more suites.
 * They are not rungs, but they are part of the ladder's report: a board whose suite failed fails the run.
 * A board's job is read from the tracker's storyboard table; `title` is used when the tracker has no row for it.
 */
export interface BoardSpec {
  id: string;
  title: string;
  parts: Part[];
}

export const BOARDS: BoardSpec[] = [
  { id: "S1", title: "Build a feature against production's data", parts: [{ title: "One real T3 Code thread builds pinned posts in a sandbox's workspace, on a fork of production's db", suite: "loop-iterate" }] },
  {
    id: "S2",
    title: "Will this migration survive production?",
    parts: [
      { title: "At API level, no LLM", suite: "story" },
      { title: "From a real T3 Code thread", suite: "story-t3" },
    ],
  },
  { id: "S3", title: "Does it build and boot the way Railway will run it?", parts: [{ title: "One real T3 Code thread is handed a branch that fails to build and then crashes on start, and ends green", suite: "loop-build" }] },
  { id: "S4", title: "Ship it", parts: [{ title: "A merge reaches production through Railway's own machinery, no LLM", suite: "ship" }] },
  { id: "S5", title: "Reproduce a production bug", parts: [{ title: "One real T3 Code thread reproduces the bug on a fork of production's db, fixes it and sees it pass on the fork", suite: "loop-debug" }] },
  { id: "S6", title: "Review a teammate's change", parts: [{ title: "The dashboard's panel for the author's sandbox, as a reviewer sees it", suite: "review" }] },
  {
    id: "S7",
    title: "Start from where we left off",
    parts: [
      { title: "At the command line, no LLM: save a template, start two sandboxes from it at once", suite: "template" },
      { title: "From two real T3 Code threads: one saves, a new one picks up from the template", suite: "loop-template" },
    ],
  },
  {
    id: "S8",
    title: "No IaC? Still works",
    parts: [
      { title: "At the command line, no LLM, local Docker", suite: "no-iac" },
      { title: "From a real T3 Code thread, local Docker", suite: "no-iac-t3" },
    ],
  },
  {
    id: "S9",
    title: "Try it n ways. Keep the one that works.",
    parts: [
      { title: "The sweep at API level, no LLM", suite: "parallel-sweep" },
      { title: "The n-way MCP tools, no model", suite: "parallel-mcp" },
      { title: "From a real T3 Code thread", suite: "parallel-t3" },
    ],
  },
  { id: "Q", title: "Isolation: a sandbox cannot reach the environment it was made in", parts: [{ title: "At the network, no LLM: production's private names and addresses, tried from the machine and from the slice's containers", suite: "isolation" }] },
];

/** Reports that are not rungs but belong on the page: the proof of rlocal itself, and the skill work. */
export const SUPPORTING: Array<{ file: string; what: string }> = [
  { file: "unit.json", what: "rlocal unit tests (plan and slices), offline" },
  { file: "macos.json", what: "rlocal end to end on this Mac's Docker" },
  { file: "linux.json", what: "rlocal end to end in a clean Linux Docker-in-Docker" },
  { file: "sandbox.json", what: "rlocal end to end inside a production Railway sandbox" },
  { file: "internet.json", what: "that sandbox, over public HTTPS from this Mac" },
  { file: "mutations.json", what: "mutation testing of rlocal: each planted bug must be caught by the harness" },
  { file: "t3-skill.json", what: "the agent skill reaches Claude Code and a T3 thread through the MCP server" },
  { file: "t3-skill-behaviour.json", what: "with and without the skill: does the agent's behaviour change in T3" },
  { file: "raildev-full.json", what: "the whole seven-service demo inside a raildev sandbox (not only the api slice)" },
];
