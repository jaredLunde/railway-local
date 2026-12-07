#!/usr/bin/env node
// rlocal as an MCP server, for an agent that works OUTSIDE the environment:
// it reaches the workspace (a sandbox, or the user's directory) through these tools to run a slice
// of the project next to it and to see what state that slice is in.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning mcp/server.ts
//
// Speaks MCP over stdio. Planning, status, check and env call rlocal's modules
// in this process; `up` and `down` run `bin/rlocal` so a long build never
// blocks a tool call. Six tools carry an MCP App (`ui://railway-dev/canvas.html`),
// one document with a view per job: plan draws the slice against the project,
// up draws a bring-up that keeps itself current, check draws its evidence,
// show draws the architecture, fork draws the fork tree and sweep the
// comparison. Status, logs, env and down answer in text, so
// polling never stacks frames in the conversation (mcp/app/DESIGN.md).
// Nothing is written to stdout except the protocol.
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, relative, resolve } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { requestServer } from "../src/apply-client.ts";
import { connectionTo, disconnect, lendConnection, lentPathFor, startSession } from "../src/connection.ts";
import type { Lending } from "../src/connection.ts";
import { check } from "../src/check.ts";
import type { CheckResult } from "../src/check.ts";
import { diffApplied } from "../src/diff.ts";
import { containerLogs, dockerAvailable, sleep } from "../src/docker.ts";
import { findConfigFile } from "../src/evaluate.ts";
import { mapTrees, projectRoot, warmToken } from "../src/link.ts";
import { load } from "../src/load.ts";
import type { Loaded, Options } from "../src/load.ts";
import { CRON_KEY, ROUTER_KEY, STORAGE_KEY } from "../src/plan.ts";
import type { Slice } from "../src/plan.ts";
import { heldToken, templateName } from "../src/raildev.ts";
import { MAX_FORKS, SANDBOX_SIZES, forkLabels, loadForSandbox, planInSandbox, sandboxExport, sizeNameOf, toSandboxSize } from "../src/sandbox.ts";
import { sandboxRoom } from "../src/raildev.ts";
import { assign, forksMadeSaid, forksShortSaid, measureTried, ranNothing, sweepForks, sweepForksSaid, dataTruthLine, provedOnSaid, dataTruthShort, describeSweep, failingNow, forksToMake, quietWords, silentWords, HOME_NEEDS, SMALL_IS, SMALL_SEEN, logsScript, outputTail, parseRun, productionLine, runScript, sweepCandidates, verdictOf } from "./fanout.ts";
import type { Sweep, SweepRow } from "./fanout.ts";
import { mask } from "../src/ui.ts";
import { appDocument } from "./app/document.ts";
import { registerSkills } from "./skills.ts";
import { buildCanvas, describeCanvas, framed, leanStatus, maskUrlPasswords, onScreen, parseUpLog, planSecrets, scrub, toOptions, toTarget, toUpArgs, toVolumes } from "./model.ts";
import type { Canvas, JobView, SliceInput, TargetName } from "./model.ts";
import * as remote from "./remote.ts";
import { NO_CLIENT, atHome, clientAttached, holdRelay, selfOf, sendUp, travels } from "./inside.ts";
import type { AskDaemon, Serving } from "./inside.ts";
import { insideRewrite } from "./skill-inside.ts";
export type { Serving } from "./inside.ts";
import { ACTS_ON_OWN, NoSuchSandbox, READS_ANY, aimOf, capturesIn, channelOf, describeRows, doingWords, goneWords, lineageWords, liveIn, nameOf, namedArguments, forkNamedRefusal, notInSandboxLine, pagesInSlice, pick, previewsOfDomains, projectDirOf, survey } from "./sandboxes.ts";
import type { Doing, Listed } from "./sandboxes.ts";
import { PLAN_FILE_DIFFERS, changesGiven, changesOf, codeAgainstBase, fileDiffers, describeChanges, fromFileSaid, lastCheckSaid, verifiedForShip } from "./changes.ts";
import type { CheckStanding } from "./changes.ts";
import type { VerifiedRecord } from "./changes.ts";
import { describeAddresses, describeProduction, lookAt, lookedSaid, mayLook, productionOf, ship, userGh } from "./ship.ts";
import type { Address, Looked } from "./ship.ts";
import { describePages, pagesFor, recordPages, requestPages, requestSettled, seenSaid, standingPages } from "./pages.ts";
import type { PageResult } from "./pages.ts";
import type { Carried, HomeState } from "./open.ts";
import { FORK_CARRIES, HANDOVER_PATH, describeHome, describeOpen, homeStateOf, ensureSession, handoverNote, parsePrepared, prepareScript, registerHost } from "./open.ts";
import { EDIT_ITEM, HASH_RULE, NO_CHANNEL, lastLiveLine, describeDev, describeProductionGate, describePromotion, devFailure, devOf, liveSaid, probeTiming, productionGateOf, promotionFailure, NO_LOCAL_DAEMON, buildingLine, checkRanSaid, checkVerdict, describeRun, failureWords, lockedWords, forInsideHome, notReadyWords, otherCopyWords, describeImageRuns, imageRunNote, RUN_PROPERTIES, Seen, insideAddresses, verifyInside, logsLead, behindAfterEdit, behindInStatus, idledOut, idleAsked, CAPTURE_KEPT, describeKeep, describeLeft, mountedForks, namedHomeLine, probesOf, exportsSaid, resumeSaid, fileTool, homeLine, localChangeNote, pathsOf, runTool, statPaths, whereLine } from "./workspace.ts";
import type { Baseline, Channel, CheckSummary, ImageRun, LastLive, RunReply, InsideAddress, Passed, Where } from "./workspace.ts";

const HERE = import.meta.dirname;
const RLOCAL = join(HERE, "..", "bin", "rlocal");
const RESOURCE_URI = "ui://railway-dev/canvas.html";
const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";
const DEFAULTS = { cwd: process.env.RAILWAY_MCP_CWD || process.cwd(), ...(process.env.RLOCAL_INSTANCE ? { instance: process.env.RLOCAL_INSTANCE } : {}) };
/**
 * The longest railway_status waits for what is in flight. The hosts allow far more: Claude Code's default tool-call
 * limit is 100,000,000 ms (MCP_TOOL_TIMEOUT; read from the 2.1.337 binary and proven with a 630 s call), and T3 Code
 * gives Codex 3,900 s (CODEX_T3_MCP_TOOL_TIMEOUT_SEC in its bundle). 30 minutes is under both with room, and longer
 * than any bring-up measured. (The 20 s a host gives a view's own call is another limit: a view never waits.)
 * RAILWAY_MCP_MAX_WAIT_SECONDS lowers it for a host that allows less.
 */
const MAX_WAIT_SECONDS = Math.max(1, Number(process.env.RAILWAY_MCP_MAX_WAIT_SECONDS) || 1800);
/** How long a status call waits: as long as asked, by default until the thing awaited ends. */
const waitOf = (asked: unknown): number => Math.max(0, Math.min(MAX_WAIT_SECONDS, typeof asked === "number" && Number.isFinite(asked) ? asked : MAX_WAIT_SECONDS));

// ---- tool definitions ----------------------------------------------------

const cwdProperty = {
  cwd: { type: "string", description: "Absolute path of the project: the directory that holds .railway/railway.ts, or any directory inside it (with no such file: the directory linked to a Railway environment). Normally your own working directory. Defaults to the directory this server was started in." },
};
const instanceProperty = {
  instance: { type: "string", description: "Optional name for a second copy of the same project running beside another (letters, digits, dashes). Leave it out unless you started the copy with one; use the same value on every call about that copy." },
};
const targetProperty = {
  target: { type: "string", enum: ["local", "sandbox"], description: 'Where it runs. "local": containers on this machine (needs Docker here). "sandbox": a Railway sandbox, a remote Linux VM with its own HTTPS preview URLs. The sandbox is the workspace: the code is put in it once, when it is created, and from then on you read and edit the code in the sandbox with the workspace tools. Leave it out to stay where the last railway_up put this project (local if there was none).' },
};
const followsTarget = {
  target: { type: "string", enum: ["local", "sandbox"], description: "Leave it out: the call goes wherever the last railway_up put this project. Set it only to ask about the other place." },
};
const forkProperty = {
  fork: { type: "string", description: "Sandbox only. The label of a fork made with railway_fork, to act on that fork instead of the base sandbox. Leave it out for the base." },
};
const volumesProperty = {
  volumes: { type: "object", additionalProperties: { type: "string", enum: ["fork", "new"] }, description: 'Sandbox only, and only when the sandbox is first created. Which data each stateful service starts on, by service name: {"db": "fork"} mounts a copy-on-write fork of the Railway environment\'s real db volume (its real rows, cheaply; writes stay in the sandbox and never reach the source, and the service uses the credentials that data was created with), {"db": "new"} or leaving it out starts on a new empty volume.' },
};
const sizeProperty = {
  size: { type: "string", enum: ["small", "medium", "large"], description: `Sandbox only, and only on the start that creates the sandbox: small (2 vCPU / 2 GB), medium (2 vCPU / 4 GB) or large (4 vCPU / 8 GB). Leave it out for the default, large: builds are several times faster on it, and a build needs memory beside the services already running. ${SMALL_IS}; choose it only for a project with no front-end build, or to run what is already built. ${SMALL_SEEN}. ${HOME_NEEDS}. A size cannot be changed afterwards: a larger one is a new sandbox. Forks do not have to match: railway_fork takes its own size.` },
};
const templateProperty = {
  template: { type: "string", description: 'Sandbox only, and only on the start that creates the sandbox. The name of a template saved earlier with railway_save: the new sandbox starts from that template\'s disk (the code as it was, the images already built) and its own copy-on-write fork of the data the template was saved with, so it is ready in about a minute with nothing to build, and holds what had been written when it was saved (a migration applied, rows added). The code in it is the code as it was saved; you go on editing it there. Do not pass volumes with it. railway_plan and railway_status list the saved templates when there is no sandbox.' },
};
const sliceProperties = {
  only: { type: "array", items: { type: "string" }, description: 'Run only these services, by name, e.g. ["api"]. The databases they read come along automatically; everything else is left off.' },
  without: { type: "array", items: { type: "string" }, description: "Leave these services out, even if a running one reads them." },
  images: { type: "object", additionalProperties: { type: "string" }, description: 'Run an existing image for a service instead of building its source: {"web": "ghcr.io/acme/web:abc123"}. Saves the build for services you are not changing.' },
  mounts: { type: "object", additionalProperties: { type: "string" }, description: 'Use a directory that already holds a volume\'s data (a fork of a real volume) instead of a new empty volume: {"db": "/absolute/dir"}. Key is the volume name or the name of a service with one volume.' },
  tree: {
    description:
      'Services you are EDITING: built from the code in this directory instead of run from the image the environment deployed. Needed only when the project is read from a linked Railway environment (no Railway file, or the environment decides what runs): there every service runs its deployed image, and an edit to its code does NOT run, until it is named here. A list of names (["api"]), or name -> directory when nothing says where the service\'s code is ({"api": "apps/api"}; remembered). Given alone, it is added to the slice already running. If the directory is not given and more than one could be it, the call stops and lists them rather than guess.',
    anyOf: [{ type: "array", items: { type: "string" } }, { type: "object", additionalProperties: { type: "string" } }],
  },
  all: { type: "boolean", description: "Forget the remembered slice and use the whole project." },
};

const SLICE_TEXT =
  "A slice is the part of the project you choose to run: which services, which prebuilt images, which existing data. Give no slice arguments to keep the slice from the last railway_up; give all=true for the whole project.";

const withApp = { ui: { resourceUri: RESOURCE_URI, visibility: ["model", "app"] }, "ui/resourceUri": RESOURCE_URI };

const TOOLS = [
  {
    name: "railway_plan",
    title: "Plan a slice",
    description:
      `Shows what would run for this Railway project on this machine, and what changed since it was last started, without starting anything. The project is the one described by .railway/railway.ts (Railway infrastructure as code: services, databases, buckets, functions and the references between them). Use it first to learn the project's services and how they depend on each other, or to preview a slice before railway_up. ${SLICE_TEXT} A slice passed here is only previewed; it does not replace the one that is running. ` +
      "The user is shown the plan as a picture: the slice against the whole project, what is new or changed, what is off and which references that leaves dangling, and what data each database will use. You do not need to repeat it.",
    inputSchema: { type: "object", properties: { ...cwdProperty, ...targetProperty, ...sliceProperties, ...volumesProperty, ...instanceProperty }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: withApp,
  },
  {
    name: "railway_up",
    title: "Start a slice",
    description:
      `Builds and starts the project (or a slice of it) as containers, on this machine or (target="sandbox") in a Railway sandbox, wired together the way Railway wires it: same variable names, private network names, healthchecks, pre-deploy commands, a public route per service. Call it to start, or to change the slice; not after an edit. On this machine the workspace is the project directory. In a sandbox the workspace is the sandbox: the code is put in it once, at creation, and you then edit the code in the sandbox with the workspace tools (railway_edit); every edit is built by itself, and railway_run and railway_check wait for that build. The public services get HTTPS preview URLs, and volumes={"db": "fork"} starts a database on a fork of the environment's real data. template="<name>" starts the sandbox from one saved with railway_save instead: already built, on its own fork of the data as it was saved. ${SLICE_TEXT} ` +
      "Returns immediately with a job id while the build and start continue in the background: a first build can take minutes. After calling it, call railway_status once: it returns when the start ends, READY or FAILED; do not assume it is up. Calling railway_up while a start is still in flight returns that job instead of starting another. " +
      "The user is shown one live view of the bring-up: each service moving through build, pre-deploy and deploy to Online, then the URLs, or the failing service's log. It keeps itself current while you wait, so there is nothing to narrate.",
    inputSchema: { type: "object", properties: { ...cwdProperty, ...targetProperty, ...sliceProperties, ...volumesProperty, ...templateProperty, ...sizeProperty, ...forkProperty, ...instanceProperty }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: withApp,
  },
  {
    name: "railway_status",
    title: "Status of the slice",
    description:
      "Reports the state of the slice in text: READY, STARTING, FAILED or STOPPED on the first line, then per service its state, replicas and URL or port, what data each volume holds, which services are off, and the progress or failure of the last railway_up (with the log tail when it failed). This is how you wait: while a start, forks, a sweep or an edit being applied is in flight, this call returns the moment it ends (READY, or FAILED with the failing lines); one call is enough. Also use it any time to learn what is running. It draws nothing for the user: the view from railway_up is already following the same bring-up. To put the architecture in front of the user, call railway_show.",
    inputSchema: {
      type: "object",
      properties: {
        ...cwdProperty,
        ...instanceProperty,
        ...followsTarget,
        ...forkProperty,
        forks: { type: "boolean", description: "Set only by the on-screen fork view when it refreshes itself. Leave it out." },
        wait_seconds: { type: "number", description: `Leave it out: the call returns the moment what is in flight (a start, forks coming up, a sweep, an edit being applied) ends, READY or FAILED, and at once when nothing is. Set it only to cap the wait, 0 to ${MAX_WAIT_SECONDS} seconds.` },
        view: { type: "boolean", description: "Set only by the on-screen view when it refreshes itself. Leave it out." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "railway_check",
    title: "Prove the wiring",
    description:
      "Proves the running slice is wired correctly, independent of the application code: for every variable that references another resource it connects from inside the consuming service's own container (and logs in, for Postgres and Redis URLs), requests every public route through the local router, and reads every healthcheck. Use it after railway_status reports READY, and again after a change, to verify rather than assume. Returns each check as passed or failed with the reason. The user is shown the result as evidence: a one-line verdict, then every check with what was tested, from where, and the answer, failures first. Give them the verdict; do not list the checks again.",
    inputSchema: { type: "object", properties: { ...cwdProperty, ...instanceProperty, ...followsTarget, ...forkProperty, fresh: { type: "boolean", description: "Sandbox only. Run every probe again. Left out, the sandbox's daemon answers from its own record when the generation and the commit are the ones it already verified, and the result says so (\"NOT RUN AGAIN: ... verified at <time>\"); after any edit, commit or apply it runs them all." } }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: withApp,
  },
  {
    name: "railway_show",
    title: "Show the architecture",
    description:
      "Puts the project's architecture canvas in front of the user: every service, database, bucket and function as Railway draws them, the references between them, each one's current state, and what the slice leaves off. Call it only when the user asks to see the architecture or the project, or when a picture of how things connect answers their question better than a sentence. It is not a way to wait or to check state (use railway_status), and one canvas per answer is enough.",
    inputSchema: { type: "object", properties: { ...cwdProperty, ...instanceProperty, ...followsTarget, ...forkProperty }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: withApp,
  },
  {
    name: "railway_fork",
    title: "Fork the sandbox",
    description:
      "Forks the running sandbox, once or many times at once: each fork is a new sandbox with a copy of the base's disk (code, built images) and its own copy-on-write fork of every data volume the base has, taken at this moment, with the slice brought up in it on its own HTTPS preview URLs. A fork sees everything written before the fork and then diverges: nothing done in a fork reaches the base, another fork, or the environment's real data. Use it to give a risky change (a migration, a destructive script) its own copy of the data, or to try alternatives side by side: one fork per alternative, then railway_sweep runs them all at once and compares. " +
      `Ask for all the forks you need in ONE call (count, or labels to name them), up to ${MAX_FORKS}: the requests go out together, the platform copies one sandbox at a time (about 2 s each), and each fork boots and starts its slice without waiting for the others, so n forks cost little more time than one. Calling again while forks are still coming up adds more. Only for a project running with target="sandbox", once railway_status says READY. Returns at once; one railway_status then waits until every fork is up and lists each with its state and URL. Address a fork afterwards with fork=<label> on railway_run, railway_up (start the slice in that fork again), the workspace tools (read and edit that fork's own code), railway_status, railway_check, railway_logs and railway_env; railway_down fork=<label> deletes one, railway_down keep=<label> deletes all but one. ` +
      "The user is shown the fork tree: the base and each fork with its state and its own preview address, and after railway_sweep what ran in each and how it came out. It follows the forks by itself.",
    inputSchema: {
      type: "object",
      properties: {
        ...cwdProperty,
        ...instanceProperty,
        count: { type: "number", description: `How many forks to make, 1 to ${MAX_FORKS}. Default 1. One per alternative you want to try; the base itself stays untouched as the reference.` },
        label: { type: "string", description: 'A short name for the fork(s), e.g. "try-index". With count above 1 they are numbered: try-index-1, try-index-2. Default "fork".' },
        labels: { type: "array", items: { type: "string" }, description: 'Instead of count: one fork per name, e.g. the names of the alternatives (["plain-index", "rename-newer"]). Letters, digits and dashes.' },
        size: { type: "string", enum: ["small", "medium", "large"], description: `The size of each fork: small (2 vCPU / 2 GB), medium (2 vCPU / 4 GB) or large (4 vCPU / 8 GB). Left out: the base's size for up to 4 forks, small for more, because every fork is a whole machine and the host they share has to hold them all. ${SMALL_IS}: enough to run a command on what is already built. A fork in which an edit must REBUILD a front end beside the running services needs medium or more. ${SMALL_SEEN}.` },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    _meta: withApp,
  },
  {
    name: "railway_sweep",
    title: "Try every candidate, one per fork",
    description:
      "Runs n alternatives at the same time, each in its own fork of the sandbox, and compares them: candidate 1 in one fork, candidate 2 in the next, and so on, never in the base. Use it when there are several ways to do something risky to data (candidate migrations, fix scripts, settings) and the question is which of them survive the real data. One call: it reuses the unused forks this checkout already has (a fork in which no candidate has run; the result says \"reused\" for each), makes the ones it lacks (one per candidate without one), waits for them, and runs. " +
      "Each candidate's command runs with sh -c inside the service's container in its fork. A verdict is given per fork from three things kept apart: the exit code (non-zero = FAIL); the measurement, if you give one: a command (usually a query in the database's service) that prints what must NOT change, such as row counts and checksums of the tables the change has no business touching, one \"name value\" per line. It is run in the untouched base first and then in every fork after its candidate, and any line that differs is reported with both values (a candidate that goes green and loses rows is a WARN, not a pass); and the command's own report, if its last line of output is a JSON object: a boolean ok / acceptable / pass decides against it, reason(s) / why / error is quoted, and its numbers are shown. " +
      "Returns one line per candidate (PASS / WARN / FAIL with the reason and the numbers). Every fork is left in the state its candidate produced, so you can look closer with railway_run fork=<label>; a fork that has run a candidate is not reused. Then railway_down keep=<fork> keeps the winner and deletes the rest. Nothing reaches the base or the Railway environment the data was forked from. " +
      "The user is shown the comparison: the question you gave, the candidate that passed with the lowest measured time and a button to keep it, the others that passed, and what was ruled out with why. Give question so it says what is being decided. Do not repeat it.",
    inputSchema: {
      type: "object",
      properties: {
        ...cwdProperty,
        ...instanceProperty,
        service: { type: "string", description: "The service whose container runs each candidate, e.g. api or db." },
        candidates: {
          description: 'The alternatives. A list of names (["sweep-01-plain-index", "sweep-02-lowercase"]) used with command; or an object of name -> the full command for that candidate ({"concurrent": "psql … -f a.sql", "locked": "psql … -f b.sql"}); or, to try several changes to the CODE in one call, an object of name -> { "edits": [the same edits railway_edit takes, each with its hash: a fork starts as a copy of the base, so the hash railway_read gave for the base\'s file is the fork\'s too], "command": "…" }: each candidate\'s edits are made in its own fork only, built there, and then its command runs (leave command out of a candidate to use the shared command: the same check for every way). Each row names the generation it ran on.',
          anyOf: [{ type: "array", items: { type: "string" } }, { type: "object", additionalProperties: { anyOf: [{ type: "string" }, { type: "object", properties: { command: { type: "string" }, edits: { type: "array", items: { type: "object" } } } }] } }],
        },
        command: { type: "string", description: 'With a list of names: the command to run for each, with {candidate} where the name goes, e.g. "bun run migrations/pending/try.ts {candidate}".' },
        measure: { type: "string", description: "Optional but recommended: a command that prints what must stay the same, one \"name value\" per line (for example psql -Atc with a select per table of count and md5). It is tried once in the base BEFORE any fork is made (it only reads): if it does not run there, no fork is made, nothing is run and the result is its error. Then run in every fork after its candidate; differences are reported per fork." },
        measure_service: { type: "string", description: "The service whose container runs measure, e.g. db. Default: the same as service." },
        question: { type: "string", description: 'What is being decided, as one short question in the user\'s terms, e.g. "Which migration makes handles unique without losing rows?". The comparison the user sees leads with it, so they know what the candidates are candidates for. Always give it.' },
        timeout_seconds: { type: "number", description: "How long each candidate may run, 1 to 600. Default 300." },
      },
      required: ["service", "candidates"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    _meta: withApp,
  },
  {
    name: "railway_save",
    title: "Save the sandbox as a template",
    description:
      "Saves the running sandbox under a name, as a template to start from later: its disk as it is now (the code, the images built there) together with a copy-on-write fork of every data volume it has, including everything written to them so far (a migration you applied, rows you added). The sandbox keeps running and is not changed. Later, in this conversation or another, by this person or a teammate, railway_up target=\"sandbox\" template=\"<name>\" starts a new sandbox from it in about a minute with nothing to build, each on its own fork of that data; it can be started from any number of times. Use it when the person wants to come back to this state, hand it to someone, or keep a set-up they would not want to redo. Only for a project running with target=\"sandbox\", once railway_status says READY. Takes from ten seconds to a minute or two (the call waits for it). A template stays until it is deleted (railway_down template=\"<name>\"), also after the sandbox is gone; saving under a name that exists replaces that template. Text only.",
    inputSchema: {
      type: "object",
      properties: { ...cwdProperty, name: { type: "string", description: 'What to call the template: letters, digits, dashes, dots and underscores, e.g. "pinned-posts". Pick a name the person will recognise; tell them the name.' }, ...instanceProperty, ...forkProperty },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "railway_logs",
    title: "Service logs",
    description: "Returns the most recent log lines of one service's containers (all replicas), or of the last build and start when the service has no container yet. Use it when railway_status shows a service as crashed, unhealthy or failed, or to see what a request did. Known secret values are masked. Text only.",
    inputSchema: {
      type: "object",
      properties: { ...cwdProperty, service: { type: "string", description: "Service name as shown by railway_status, e.g. api." }, lines: { type: "number", description: "How many lines per container, 1 to 400. Default 60." }, ...instanceProperty, ...followsTarget, ...forkProperty },
      required: ["service"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "railway_env",
    title: "Service variables",
    description: "Lists the environment variables one service runs with and where each comes from (written in railway.ts, a reference to another resource, a generated secret, a local override, or missing). Use it to see what a service is actually given, for example which database URL it reads. Secret values are always masked; this tool never returns them in full. Text only.",
    inputSchema: { type: "object", properties: { ...cwdProperty, service: { type: "string", description: "Service name, e.g. api." }, ...instanceProperty, ...followsTarget, ...forkProperty }, required: ["service"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "railway_run",
    title: "Run a command in a service",
    description:
      "Runs one shell command inside a running service's own container (its files, its variables, its network), and returns the output and exit code. Use it for a one-off the slice does not run by itself: a pending migration (for example service=api, command=\"bun run src/migrate.ts\"), a script, a SQL statement through the database's own client (service=db, command=\"psql -U postgres -d railway -c 'select count(*) from users'\"), or to look at what the service sees. It runs wherever the slice runs: on this machine, in the sandbox, or with fork=<label> in one fork, so a risky command can be tried on a fork's copy of the data first. It changes whatever the command changes, in that copy only; nothing reaches the Railway environment the data was forked from. Output is the last 200 lines, whole (a long line such as one line of JSON arrives intact), and known secrets are masked. The result's first line says what data that service is really on, checked in the sandbox each time. Do not use it to print secrets (no printenv, no cat of env files). Text only.",
    inputSchema: {
      type: "object",
      properties: { ...cwdProperty, service: { type: "string", description: "Service name as shown by railway_status, e.g. api or db." }, command: { type: "string", description: "The shell command, run with sh -c in the service's working directory." }, timeout_seconds: { type: "number", description: "How long it may run, 1 to 600. Default 120." }, ...instanceProperty, ...followsTarget, ...forkProperty },
      required: ["service", "command"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "railway_down",
    title: "Stop the slice",
    description:
      "Stops and removes every container of this project copy, and cancels a start still in flight. Source files are never touched. With volumes=false (the default) database and volume data is kept and the next railway_up finds it again. With volumes=true the named volumes are DELETED as well: every database row, cache entry, bucket object and volume file of this copy is lost and cannot be recovered; only pass it when the user wants a clean slate. A directory given through mounts is never deleted. " +
      `In a sandbox the same call stops the containers inside and keeps the sandbox, its disk and its preview URLs for the next railway_up. destroy=true deletes the sandbox itself with every fork of it and the volume forks they hold (the environment's real volumes are never touched). Its work is exported first to the person's repository as branches (uncommitted work as a snapshot commit beside each); if that could not be verified the result says so. Its preview URLs stop working for everyone who was given them, so only when the user asks or agreed, never to tidy up after a job: a sandbox left running is what the user looks at, forks or continues in next. fork=<label> deletes just that fork; keep=<label> keeps that fork (and the base) and deletes every other fork in one call, which is how a comparison ends. A sandbox removes itself when idle (this server asks for ${idleAsked()} idle minutes when it creates one); the platform captures its disk then (code and uncommitted work, ${CAPTURE_KEPT}), and railway_up resume="<its name>" carries on from it. template="<name>" does one thing only: it deletes that saved template (and the data forks it holds) and leaves everything running alone; a template is someone's way back to their work, so delete one only when the person asks.`,
    inputSchema: { type: "object", properties: { ...cwdProperty, ...instanceProperty, ...followsTarget, ...forkProperty, volumes: { type: "boolean", description: "Also delete this copy's data volumes. Irreversible. Default false." }, destroy: { type: "boolean", description: "Sandbox only: delete the sandbox and all its forks, not just stop the slice. Preview URLs stop working. Default false." }, keep: { type: "string", description: "Sandbox only: the label of the one fork to keep. Every other fork is deleted with its copy of the data; the base sandbox and the kept fork go on running. Nothing else is stopped." }, template: { type: "string", description: "Delete the saved template with this name, and nothing else. Irreversible. Sandboxes already started from it keep running on their own forks." } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];

/**
 * The workspace tools (docs/design/workspace.md section 7): always offered,
 * until the workspace path is the only one. Their requests and words are in mcp/workspace.ts.
 */
const workspaceTarget = {
  sandbox: { type: "string", description: "Any running sandbox of the environment, by its name or id (or the start of its id), whoever started it and from whichever machine. Leave it out for your home workspace. railway_status lists them when you have none." },
  fork: { type: "string", description: "A fork of the sandbox, by its label, to act in that fork instead. Leave it out for the base." },
};
export const WORKSPACE_TOOLS = [
  {
    name: "railway_read",
    title: "Read files in the sandbox",
    description:
      "Reads files of the project where it actually lives: in the sandbox (the sandbox is the workspace; the files on this machine are not what runs). Several files in one call, each whole or a range of lines. Returns each file's content with its hash (pass that hash to railway_edit or railway_write when you change the file), or why not (missing, binary, over 256 KiB, outside the workspace). Use this, not your own file reader, for the project's code; use railway_search first when you do not know where something is. The result's first line says which sandbox, branch and generation it shows.",
    inputSchema: {
      type: "object",
      properties: { paths: { type: "array", description: 'The files, relative to the workspace root: a path, or {"path", "from", "to"} for a range of lines (1-based, inclusive). Up to 40.', items: { anyOf: [{ type: "string" }, { type: "object", properties: { path: { type: "string" }, from: { type: "number" }, to: { type: "number" } }, required: ["path"] }] } }, path: { type: "string", description: "One file, instead of paths." }, from: { type: "number" }, to: { type: "number" }, ...workspaceTarget, ...cwdProperty },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "railway_search",
    title: "Search the code in the sandbox",
    description:
      "Searches the project's files in the sandbox for a regular expression and returns every match with the lines around it, so you rarely need to read the file afterwards. Narrow with globs. Use this, not a local grep: the code that runs is in the sandbox.",
    inputSchema: {
      type: "object",
      properties: { pattern: { type: "string", description: "A regular expression (ripgrep syntax)." }, globs: { type: "array", items: { type: "string" }, description: 'Only these paths, e.g. ["apps/api/**/*.ts"]. Prefix with ! to exclude.' }, context: { type: "number", description: "Lines shown before and after each match, 0 to 10. Default 2." }, max: { type: "number", description: "At most this many matches, 1 to 500. Default 100." }, ...workspaceTarget, ...cwdProperty },
      required: ["pattern"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "railway_list",
    title: "List files in the sandbox",
    description: "Lists a directory of the project in the sandbox, or every path matching a glob, with each entry's type and size. Ignored files (dependencies, build output) are left out.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: 'A directory relative to the workspace root. Default: the root.' }, glob: { type: "string", description: 'Instead of path: a glob, e.g. "apps/**/migrations/*.sql".' }, ...workspaceTarget, ...cwdProperty }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "railway_edit",
    title: "Edit files in the sandbox",
    description:
      `Changes the project's files in the sandbox by exact replacement: each edit names a file, the exact text to replace (old), what to put there (new) and the file's hash. Several edits, across several files, in ONE call. old must occur exactly once unless all=true. ${HASH_RULE} A refusal says which operation and why, with the nearest text of the file. An edit can also delete a file (delete=true) or rename it (rename_to). The result gives each changed file's new hash, the edited region as the file now stands, the generation the edit produced and, per service it touches, whether the edit is already live (a dev server reloaded it, or the service restarted) or a build was started; when it says live, no railway_status call is needed, and railway_run and railway_check wait for a build, so there is nothing to wait for by hand. This is how you edit in the sandbox: your own file tools change files on this machine, which are not what runs.`,
    inputSchema: {
      type: "object",
      properties: {
        edits: { type: "array", description: "The edits, applied in order, all or none. Up to 100.", items: EDIT_ITEM },
        path: { type: "string", description: "For one edit, instead of edits." },
        old: { type: "string" },
        new: { type: "string" },
        hash: { type: "string", description: "With path: REQUIRED, the file's hash as you last saw it (from railway_read, or from the result of your last edit of it)." },
        all: { type: "boolean" },
        ...workspaceTarget,
        ...cwdProperty,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "railway_write",
    title: "Write files in the sandbox",
    description:
      "Creates or overwrites whole files of the project in the sandbox: several in one call, all or none, missing directories made. For a change to part of an existing file use railway_edit (smaller, and it cannot clobber the rest). A file that does not exist yet needs no hash; overwriting a file that exists REQUIRES its hash (from railway_read, or from the result of your last edit of it) and is refused, never merged, if the file is not that. The result gives each file's new hash, the generation produced and what is rebuilding.",
    inputSchema: { type: "object", properties: { files: { type: "array", description: "The files to write. Up to 50.", items: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, hash: { type: "string", description: "REQUIRED to overwrite a file that exists: its hash from railway_read or from the result of your last edit of it. Leave out only for a file that does not exist yet" } }, required: ["path", "content"] } }, path: { type: "string", description: "For one file, instead of files." }, content: { type: "string" }, hash: { type: "string", description: "With path: the hash of the file being overwritten." }, ...workspaceTarget, ...cwdProperty }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "railway_open",
    title: "Open the sandbox in the host",
    description:
      "Opens the sandbox as an environment in the user's coding host, so an agent can run inside it, beside the code, with its own file tools (the same sandbox, code, data and results; nothing is copied or converted). Call it only when the person asks to open the sandbox or to work inside it. Takes about 45 s the first time on a sandbox and 10 to 15 s after; the result says what the person does next (one sign-in of their agent the first time). The thread you are in stays here and keeps working through the workspace tools.",
    inputSchema: { type: "object", properties: { note: { type: "string", description: "For the agent that will run inside: what the person asked for and where things stand, in a few sentences. It is left in the sandbox as the hand-over note." }, ...workspaceTarget, ...cwdProperty }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "railway_ship",
    title: "Ship the verified commit",
    description:
      'Ships what was verified, when the person says "ship it": pushes the commit the last passing railway_check recorded to a branch on the person\'s remote, with their own git (their branch, index and uncommitted changes are not touched). pr=true opens a pull request. merge=true merges it, and only if the tree the merge would produce is exactly the tree that was verified: if the target branch moved so that it would not be, nothing merges and the result says which paths differ and what to do. The person\'s approval of this tool call in their agent host is the confirmation to merge, whether it is called on their machine or from inside the sandbox (then the client on their machine pushes and merges): nothing asks a second time. After a merge the result says what the merge set off, as far as it can be known (the remote\'s own lines from the push, a deployment\'s outcome or that it is still in flight, or that it is UNKNOWN), production\'s public addresses when they can be known, and ends with the three things to tell the person, in order: merged at which commit; the branch holds exactly what was verified; production running it (with an address, how to ask it yourself; with none and a deploy that reported success, say yes by the deploy\'s own output first and the limit after), in flight or unknown, and how that is known. Say all three; a merge that says nothing of a deployment is not "nothing was deployed". Called from inside a sandbox, where production cannot be requested, the person\'s machine asks production itself after the merge (a read-only GET) and the third line holds what it saw: quote it; look=true asks again later and ships nothing. Never push or merge the sandbox\'s work any other way.',
    inputSchema: { type: "object", properties: { branch: { type: "string", description: "The branch to push to. Default: the sandbox's own branch name." }, pr: { type: "boolean", description: "Open a pull request." }, merge: { type: "boolean", description: "Merge it into its target, if and only if the merged tree would be the verified tree." }, into: { type: "string", description: "The branch to merge into. Default: the branch the sandbox was started from." }, look: { type: "boolean", description: "Ship nothing: only ask production again, read-only (a GET of the addresses the remote's own lines named at the last ship and the Railway file's, made from the person's machine), and say what answered. For after a ship, from inside a sandbox or outside." }, ...workspaceTarget, ...cwdProperty }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
];


// The working method (which slice for which job, plan first, wait, check,
// exercise the change, stop) lives in the skill this server carries
// (mcp/skill/railway): registerSkills puts a pointer to it at the head of
// these instructions. What stays here is what the skill cannot say for the
// server: what it is, and that some results are already on the user's screen.
const INSTRUCTIONS =
  "Runs a Railway project (.railway/railway.ts in the working directory), on this machine or in a Railway sandbox on a fork of the real data. " +
  "In a sandbox, the sandbox is the workspace: the code lives there. Read, search and edit it in the sandbox with these tools (railway_search, _read, _edit, _write, _run); files on this machine are not what runs. Every edit is rebuilt there by itself; railway_run and railway_check wait for it. railway_status begins with where your workspace is and how to edit it: follow that line. " +
  // Seen in real threads: a failed server named plain `railway` in the host's list was taken for this one, and railway_plan was typed into a shell.
  "They are MCP tools (mcp__<server>__railway_plan; ToolSearch loads them), not shell commands. A failed server named just `railway` is another one, not needed. " +
  "To pick up earlier work, call railway_status first. " +
  "To try something on production's data, use these tools: they make the copies. Never ask for a connection string or credentials. " +
  "When a result says something is on screen, the user already sees it: say what it means and what you do next; don't restate it.";

/** The words this server speaks about a start. */
const WORDS = () => ({
  instructions: INSTRUCTIONS,
  upReused: (name: string) => `: starting the slice in sandbox ${name}, on the code that is in the sandbox. Builds can take minutes.`,
  upTemplate: (name: string) => `: creating a sandbox from the saved template "${name}" (its disk with the code and the images already built, and its own fork of the data it was saved with). Nothing is rebuilt unless the code is changed; expect READY in about a minute.`,
  upNew: ": creating a sandbox, putting the code in it once, and building there. After that the sandbox is the workspace: edit the code in the sandbox with the workspace tools. Builds can take minutes.",
});

// ---- jobs: one background `rlocal up` per project copy -------------------

interface JobFile {
  id: string;
  pid: number;
  startedAt: string;
  args: string[];
  log: string;
  exit: string;
}

const jobFile = (loaded: Loaded): string => loaded.state.path("mcp", `up-${loaded.plan.slug}.json`);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readTail(file: string, bytes = 256 * 1024): string {
  try {
    const size = statSync(file).size;
    const fd = openSync(file, "r");
    const buffer = Buffer.alloc(Math.min(size, bytes));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    closeSync(fd);
    return buffer.toString("utf8");
  } catch {
    return "";
  }
}

function readJob(loaded: Loaded): { job: JobView; file: JobFile } | undefined {
  let file: JobFile;
  try {
    file = JSON.parse(readFileSync(jobFile(loaded), "utf8")) as JobFile;
  } catch {
    return undefined;
  }
  const started = Date.parse(file.startedAt);
  const progress = parseUpLog(readTail(file.log));
  let exitCode: number | undefined;
  let endedAt = Date.now();
  if (existsSync(file.exit)) {
    exitCode = Number(readFileSync(file.exit, "utf8").trim());
    endedAt = statSync(file.exit).mtimeMs;
  }
  const state: JobView["state"] = exitCode === undefined ? (alive(file.pid) ? "running" : "failed") : exitCode === 0 ? "succeeded" : "failed";
  if (state === "failed") {
    progress.step = "failed";
    progress.error ??= exitCode === undefined ? "the start was interrupted before it finished" : `rlocal up exited ${exitCode}`;
  }
  return { file, job: { id: file.id, state, startedAt: file.startedAt, elapsedMs: Math.max(0, Math.round(endedAt - started)), progress, ...(exitCode === undefined ? {} : { exitCode }) } };
}

function startJob(loaded: Loaded, options: Options): JobView {
  const id = randomBytes(4).toString("hex");
  const directory = loaded.state.path("mcp");
  mkdirSync(directory, { recursive: true });
  const file: JobFile = { id, pid: 0, startedAt: new Date().toISOString(), args: toUpArgs(options), log: join(directory, `up-${loaded.plan.slug}-${id}.log`), exit: join(directory, `up-${loaded.plan.slug}-${id}.exit`) };
  // Its own process group and no ties to this server: the environment outlives
  // the conversation that started it. The shell records how `up` ended.
  const child = spawn("/bin/sh", ["-c", '"$0" "$@" > "$RLOCAL_JOB_LOG" 2>&1; echo $? > "$RLOCAL_JOB_EXIT"', RLOCAL, ...file.args], {
    cwd: loaded.evaluated.root,
    detached: true,
    stdio: "ignore",
    // The token this server already holds (no IaC file: `up` reads the linked environment again) saves the job minting its own.
    // Workspace mode: the daemon this `up` starts watches the tree and builds each generation itself (no follower).
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "", RLOCAL_INSTANCE: "", RLOCAL_JOB_LOG: file.log, RLOCAL_JOB_EXIT: file.exit, ...(loaded.environment?.linked && heldToken() ? { RLOCAL_RAILDEV_TOKEN: heldToken()! } : {}) },
  });
  child.unref();
  file.pid = child.pid ?? 0;
  writeFileSync(jobFile(loaded), `${JSON.stringify(file, null, 2)}\n`);
  return { id, state: "running", startedAt: file.startedAt, elapsedMs: 0, progress: { step: "plan", built: [], buildFailed: [], started: [] } };
}

// While an `up` is in flight, status reuses the plan made when it started
// rather than loading again: `load()` rewrites state.json, and so does `up`
// when it finishes.
const inFlight = new Map<string, Loaded>();
const cacheKey = (options: Options): string => `${resolve(options.cwd)}|${options.instance ?? ""}`;

async function loadFor(options: Options): Promise<Loaded> {
  const key = cacheKey(options);
  const cached = inFlight.get(key);
  if (cached && !options.slice) {
    if (readJob(cached)?.job.state === "running") return cached;
    inFlight.delete(key);
  }
  return load(options);
}

// ---- tools ---------------------------------------------------------------

type ToolResult = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };

// Claude Code hands the model `structuredContent` in place of the text when a
// result has both, so the words lead the structured form as `summary`; the
// app view ignores that key.
const text = (body: string, structuredContent?: Record<string, unknown>): ToolResult => ({ content: [{ type: "text", text: body }], ...(structuredContent ? { structuredContent: { summary: body, ...structuredContent } } : {}) });

/** Arguments that only mean something in a sandbox are refused on this machine rather than ignored. */
function refuseSandboxOnly(input: SliceInput): void {
  if (input.volumes && typeof input.volumes === "object" && Object.keys(input.volumes).length) throw new Error('volumes chooses which of the environment\'s volumes a sandbox starts on, so it needs target="sandbox". On this machine, mounts takes a directory of existing data.');
  if (input.fork) throw new Error('fork names a fork of a sandbox, so it needs target="sandbox".');
}

function requireDocker(): void {
  if (!dockerAvailable()) throw new Error("Docker is not running. These tools need a Docker daemon with Compose (Docker Desktop, OrbStack, Colima).");
}

/** Named volumes of this copy that already exist, without the project prefix. Undefined when Docker cannot say. */
/** Is this directory a mount point: on another device than its parent. False when it cannot be read. */
function isMountPoint(path: string): boolean {
  try {
    return statSync(path).dev !== statSync(dirname(path)).dev;
  } catch {
    return false;
  }
}

function existingVolumes(loaded: Loaded): string[] | undefined {
  const prefix = `${loaded.plan.slug}_`;
  const listed = spawnSync("docker", ["volume", "ls", "-q", "--filter", `name=${prefix}`], { encoding: "utf8", timeout: 5000 });
  if (listed.status !== 0) return undefined;
  return listed.stdout.split("\n").filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length));
}

const clip = (lines: string[], count: number): string[] => lines.filter(line => line.trim() !== "").slice(-count).map(line => (line.length > 220 ? `${line.slice(0, 217)}...` : line));

/** The last lines a failing service wrote: its build log if it never got a container, else its container's log. */
function failureLogs(loaded: Loaded, canvas: Canvas): Record<string, { lines: string[]; source: string }> {
  const secrets = secretsOf(loaded);
  const out: Record<string, { lines: string[]; source: string }> = {};
  const rows = loaded.compose.ps();
  for (const node of canvas.nodes.filter(candidate => ["failed", "crashed", "unhealthy"].includes(candidate.state) || candidate.stages?.some(step => step.state === "failed")).slice(0, 3)) {
    const service = loaded.plan.services.find(candidate => candidate.name === node.name);
    if (!service) continue;
    const predeployFailed = node.stages?.some(step => step.id === "predeploy" && step.state === "failed");
    const row = rows.find(candidate => candidate.service === (predeployFailed ? `${service.key}-predeploy` : service.key)) ?? rows.find(candidate => candidate.service === service.key);
    if (node.state === "failed" || !row) {
      const body = scrub(readTail(loaded.state.path("build", `${service.key}.log`), 32 * 1024), secrets, mask);
      if (body.trim()) out[node.name] = { lines: clip(body.split("\n"), 14), source: "build log" };
      continue;
    }
    const body = scrub(containerLogs(row.name, 40), secrets, mask);
    if (body.trim()) out[node.name] = { lines: clip([...new Set(body.split("\n"))], 14), source: predeployFailed ? "pre-deploy output" : `log of ${row.name}` };
  }
  return out;
}

function snapshot(tool: string, loaded: Loaded, options: Options, extra: { checks?: Awaited<ReturnType<typeof check>> } = {}): Canvas {
  const found = readJob(loaded);
  const input = {
    tool,
    plan: loaded.plan,
    project: loaded.evaluated.project,
    cwd: loaded.evaluated.root,
    ...(options.instance ? { instance: options.instance } : {}),
    ...(loaded.state.state.slice ? { slice: loaded.state.state.slice } : {}),
    containers: loaded.compose.ps(),
    ...(found ? { job: found.job } : {}),
    ...(extra.checks ? { checks: extra.checks } : {}),
  };
  const volumes = existingVolumes(loaded);
  // Inside a home, a store on a volume the platform mounted is the data the sandbox was started with (a fork), said as that.
  const forks = selfOf() ? mountedForks(loaded.plan.services, isMountPoint) : {};
  if (Object.keys(forks).length) Object.assign(input, { forks });
  const first = buildCanvas({ ...input, ...(volumes ? { existingVolumes: volumes } : {}) });
  if (first.phase !== "failed" && first.phase !== "degraded") return first;
  // Something is down: put its last log lines on the picture.
  return buildCanvas({ ...input, ...(volumes ? { existingVolumes: volumes } : {}), logs: failureLogs(loaded, first), now: new Date(first.capturedAt) });
}

function secretsOf(loaded: Loaded): string[] {
  return planSecrets(loaded.plan, loaded.state.state.secrets);
}

function jobLogTail(loaded: Loaded, lines: number): string {
  const found = readJob(loaded);
  if (!found) return "";
  return scrub(readTail(found.file.log, 64 * 1024).trimEnd().split("\n").slice(-lines).join("\n"), secretsOf(loaded), mask);
}

function nextStep(canvas: Canvas, loaded: Loaded): string {
  switch (canvas.phase) {
    case "starting":
      return "Not ready yet. Call railway_status again: it returns the moment the start ends, READY or FAILED. The bring-up view on screen is following it for the user.";
    case "ready":
      return canvas.checks ? "" : `Everything in the slice is up${canvas.tool === "railway_status" ? ", and the bring-up view on screen already shows the user each service Online with its URL" : ""}. Call railway_check to prove the wiring.`;
    case "failed":
      return `The last railway_up failed. Tail of its output:\n${jobLogTail(loaded, 25)}\nFix the cause (railway_logs shows a service's own log), then call railway_up again.`;
    case "stopped":
      return "Nothing is running. Start it with railway_up.";
    case "degraded":
      return "Something in the slice is not up. Use railway_logs on the service that is not healthy.";
    default:
      return "";
  }
}

/**
 * A tool that draws a frame hands over the whole canvas (the app reads it)
 * and says what is on screen; one that draws nothing hands the model the
 * facts only.
 */
function result(canvas: Canvas, loaded: Loaded, lead = "", full = framed(canvas.tool)): ToolResult {
  const shown = onScreen(canvas.tool, canvas.mode);
  const body = [lead, describeCanvas(canvas), nextStep(canvas, loaded), shown].filter(Boolean).join("\n");
  if (full) return text(body, { ...(shown ? { on_screen: shown } : {}), ...(canvas as unknown as Record<string, unknown>) });
  return text(body, leanStatus(canvas));
}

/** The slice `state.json` remembers, read without going through `load()`, which would replace it. */
function storedSlice(cwd: string): Slice | undefined {
  try {
    // No IaC file: the directory's link says where the project is rooted (src/link.ts).
    return (JSON.parse(readFileSync(join(projectRoot(cwd), ".railway", "local", "state.json"), "utf8")) as { slice?: Slice }).slice;
  } catch {
    return undefined;
  }
}

async function toolPlan(input: SliceInput): Promise<ToolResult> {
  const options = toOptions(input, DEFAULTS);
  if (targetOf(input, options, { starts: true }) === "sandbox") return sandboxPlan(input, options);
  refuseSandboxOnly(input);
  const cached = inFlight.get(cacheKey(options));
  if (cached && readJob(cached)?.job.state === "running" && options.slice) throw new Error("A railway_up is still starting this project. Wait for railway_status to report READY or FAILED before planning a different slice.");
  const remembered = options.slice ? storedSlice(options.cwd) : undefined;
  // No IaC file: the plan is read again from the environment the directory is linked to (ignored when there is a file).
  const loaded = await loadFor({ ...options, refresh: true });
  const proposed: Slice | undefined = loaded.state.state.slice;
  const changes = diffApplied(loaded.state.state.applied, loaded.rendered.compose.services);
  if (options.slice) {
    // Only a preview: put back the slice the running copy was started with.
    loaded.state.state.slice = remembered;
    loaded.state.save();
  }
  const canvas = buildCanvas({
    tool: "railway_plan",
    plan: loaded.plan,
    project: loaded.evaluated.project,
    cwd: loaded.evaluated.root,
    ...(options.instance ? { instance: options.instance } : {}),
    ...(proposed ? { slice: proposed } : {}),
    changes,
    firstRun: !loaded.state.state.applied,
    ...(dockerAvailable() ? (volumes => (volumes ? { existingVolumes: volumes } : {}))(existingVolumes(loaded)) : {}),
  });
  const touched = changes.filter(change => change.kind !== "same" && !change.service.endsWith("-predeploy") && ![ROUTER_KEY, STORAGE_KEY, CRON_KEY].includes(change.service));
  const lines = [describeCanvas(canvas)];
  if (loaded.environment?.linked) lines.unshift(`${loaded.environment.linked.notice} Services run the images and variables that environment deployed; data here is this copy's own.`);
  if (!loaded.state.state.applied) lines.push("Nothing has been started yet: railway_up would create all of the above.");
  else if (touched.length === 0) lines.push("No configuration changes since the last railway_up. Code services rebuild from the working tree on every railway_up.");
  else lines.push(`Since the last railway_up: ${touched.map(change => `${change.kind} ${change.service}`).join(", ")}.`);
  const edges = canvas.edges.filter(edge => !edge.dead).map(edge => `${edge.from} -> ${edge.to}`);
  if (edges.length) lines.push(`References: ${edges.join(", ")}.`);
  for (const note of loaded.plan.notEmulated.slice(0, 5)) lines.push(`differs from Railway: ${note.subject}: ${note.message}`);
  lines.push("Start it with railway_up (same arguments).");
  const shown = onScreen("railway_plan", canvas.mode);
  lines.push(shown);
  return text(lines.join("\n"), { on_screen: shown, ...(canvas as unknown as Record<string, unknown>) });
}

/**
 * The services of a slice read from a LINKED environment (no Railway file decides what runs) that run the image the
 * environment deployed, each with the core's own answer for where its code is in this directory (src/link.ts
 * `mapTrees`: the environment's root directory, or the one directory of that name; it stops when several fit, and
 * those are given as candidates). A service named in `tree` is built from the directory and is not listed.
 */
export function imageRunsOf(loaded: Pick<Loaded, "evaluated" | "plan" | "environment">, map: typeof mapTrees = mapTrees): ImageRun[] {
  if (!loaded.environment?.linked || loaded.environment.truth !== "environment") return [];
  const built = new Set((loaded.environment.trees ?? []).map(mapping => mapping.service));
  const running = new Set(loaded.plan.services.map(service => service.name));
  const runs: ImageRun[] = [];
  for (const resource of loaded.evaluated.project.resources) {
    if (resource.type !== "service" || resource.kind === "function" || built.has(resource.name) || !running.has(resource.name)) continue;
    const image = resource.image ?? resource.source?.image ?? undefined;
    try {
      const mapped = map({ project: loaded.evaluated.project, root: loaded.evaluated.root, tree: [resource.name] }).mappings[0];
      if (mapped) runs.push({ service: resource.name, ...(image ? { image } : {}), directory: mapped.directory, how: mapped.how });
    } catch (error) {
      // Several directories could be it: the core stops and lists them. None: nothing here is this service's code (a database, a cache).
      const candidates = [...(error instanceof Error ? error.message : "").matchAll(/^ {2}(\S+) {2}\(has /gm)].map(match => match[1]!);
      if (candidates.length > 1) runs.push({ service: resource.name, ...(image ? { image } : {}), candidates });
    }
  }
  return runs;
}

/** The core's refusals about `--tree`, in the tool's own argument. */
export const treeWords = (message: string): string => message.replace(/--tree ([\w.-]+)=(<directory>|\S+)/g, (_all, name: string, directory: string) => `tree={"${name}": "${directory}"}`).replace(/--tree ([\w.-]+)/g, 'tree=["$1"]');

async function toolUp(input: SliceInput): Promise<ToolResult> {
  const options = toOptions(input, DEFAULTS);
  // `tree` given alone names what is being edited IN the slice that runs: it is added to that slice, not a slice of its own (which would be the whole project).
  if (input.tree !== undefined && options.slice && Object.keys(options.slice).length === 1 && options.slice.tree) options.slice = { ...(storedSlice(options.cwd) ?? {}), tree: options.slice.tree };
  if (targetOf(input, options, { starts: true }) === "sandbox") return sandboxUp(input, options);
  refuseSandboxOnly(input);
  requireDocker();
  if (toTarget(input.target) === "local") remote.writeTarget(stateDirOf(options.cwd), options.instance, { target: "local" });
  const key = cacheKey(options);
  const cached = inFlight.get(key);
  if (cached && readJob(cached)?.job.state === "running") {
    return result(snapshot("railway_up", cached, options), cached, "A start is already in flight for this project; this call did not start another.");
  }
  inFlight.delete(key);
  const loaded = await load(options).catch(error => {
    // Where a service's code is could not be settled (none, or several directories fit): the core stops; said with this tool's argument.
    throw input.tree !== undefined && error instanceof Error && /--tree/.test(error.message) ? new Error(`${treeWords(error.message)}\nNothing was started.`) : error;
  });
  if (readJob(loaded)?.job.state === "running") {
    inFlight.set(key, loaded);
    return result(snapshot("railway_up", loaded, options), loaded, "A start is already in flight for this project; this call did not start another.");
  }
  const job = startJob(loaded, options);
  inFlight.set(key, loaded);
  const canvas = snapshot("railway_up", loaded, options);
  // What is built from this directory and why, and what runs a deployed image whatever is edited here.
  const builtFrom = (loaded.environment?.trees ?? []).map(mapping => `${mapping.service} is BUILT FROM ${mapping.directory === "." ? "the project's root" : mapping.directory} (${mapping.how === "flag" ? "as you gave it; remembered" : mapping.how === "link" ? "as given before and kept in this directory's link" : mapping.how === "environment" ? "the environment's own root directory for it" : "the only directory of that name with a project file: a guess by name; tree names another"}): your edits there run.`).join("\n");
  const images = describeImageRuns(imageRunsOf(loaded), { target: "local", ...(options.slice?.only?.length ? { only: options.slice.only } : storedSlice(options.cwd)?.only?.length ? { only: storedSlice(options.cwd)!.only! } : {}) });
  return result(canvas, loaded, [`${loaded.environment?.linked ? `${loaded.environment.linked.notice} ` : ""}Started in the background (job ${job.id}). Builds can take minutes.`, builtFrom, images].filter(Boolean).join("\n"));
}

async function toolStatus(input: SliceInput & { wait_seconds?: number; view?: boolean; forks?: boolean }): Promise<ToolResult> {
  const options = toOptions({ cwd: input.cwd, instance: input.instance }, DEFAULTS);
  if (named(input)) return namedStatus(input as Record<string, unknown>);
  if (targetOf(input, options) === "sandbox") return sandboxStatus(input, options);
  // A thread that has just arrived on a machine with nothing of this project running: what there is to pick up is in the environment.
  // This checkout has no sandbox on record and saved its work earlier: that leads whatever this machine says (asked beside the look, bounded).
  const leading = !input.view ? ownSaveLeadFor(options) : Promise.resolve("");
  const led = async (answer: ToolResult): Promise<ToolResult> => {
    const lead = await leading;
    if (!lead || !answer.content[0] || answer.content[0].text.includes(lead)) return answer;
    const body = `${lead}\n${answer.content[0].text}`;
    return { ...answer, content: [{ type: "text", text: body }, ...answer.content.slice(1)], ...(answer.structuredContent ? { structuredContent: { ...answer.structuredContent, summary: `${lead}\n${String(answer.structuredContent.summary ?? "")}` } } : {}) };
  };
  if (!input.view && !dockerAvailable()) {
    const listing = await environmentListing(options);
    if (listing) return led(text(`Nothing of this project runs on this machine (Docker is not running here).\n${listing}`));
  }
  requireDocker();
  const deadline = Date.now() + waitOf(input.wait_seconds) * 1000;
  // A local look that is slow (a loaded machine; another copy holding the name) does not hold the listing back: it is
  // started beside the look, bounded from then, and whoever needs it below takes that same answer.
  const beside = !input.view ? setTimeout(() => void environmentListing(options), LISTING_BESIDE_MS) : undefined;
  try {
    return await led(await localStatus(input, options, deadline));
  } catch (error) {
    clearTimeout(beside);
    // This machine could not answer for the project (seen: another copy of it runs here under the same name). What
    // there is to pick up in the environment is still worth the call; the local refusal is said with it.
    const listing = !input.view ? await environmentListing(options) : "";
    const message = error instanceof Error ? error.message : String(error);
    const said = otherCopyWords(message);
    // Another directory's slice holds the name: that is an answer about this directory (nothing of it runs), not an error.
    if (said !== message) return led(text([said, listing].filter(Boolean).join("\n")));
    if (!listing) throw error;
    return led(text(`Nothing is known to run for this directory on this machine: ${message}\n${listing}`));
  } finally {
    clearTimeout(beside);
  }
}

/**
 * The lead of a status asked in a checkout with NO sandbox on record (it was destroyed, or never started here) that
 * saved its work earlier: its newest own save and how to come back, then its saves and the others'. "" when this
 * checkout's own records hold no save (the platform is not asked then), and bounded when it is asked.
 */
async function ownSaveLeadFor(options: Options): Promise<string> {
  try {
    if (remote.sandboxBackend() !== "raildev") return "";
    const site = remote.siteFor(options);
    if (remote.record(site)?.id || !remote.hasOwnSaves(site)) return "";
    const list = await within(remote.templates(site, 4000), 4500, []);
    const lead = remote.ownSaveLead(list);
    return lead ? [lead, remote.describeSaves(list)].filter(Boolean).join("\n") : "";
  } catch {
    return "";
  }
}

async function localStatus(input: SliceInput & { wait_seconds?: number; view?: boolean; forks?: boolean }, options: Options, deadline: number): Promise<ToolResult> {
  const began = Date.now();
  let looks = 0;
  for (;;) {
    // The queue is taken for each look, not for the whole wait, so the
    // on-screen view can refresh itself while the agent's call is waiting.
    let flying: JobFile | undefined;
    let again = false;
    const answer = await serial(async () => {
      const loaded = await loadFor(options);
      const found = readJob(loaded);
      if (found?.job.state === "running" && Date.now() < deadline && input.view !== true) {
        flying = found.file;
        return undefined;
      }
      const canvas = snapshot("railway_status", loaded, options);
      // The start ended, a service is still inside its ready probe: looked at again until that changes or the wait is over.
      if (input.view !== true && stillStarting(canvas) && deadline - Date.now() > 0) {
        again = true;
        return undefined;
      }
      const answer = result(canvas, loaded, "", input.view === true);
      const notReady = input.view ? "" : notReadyWords(canvas.job?.state, canvas.nodes, { seconds: Math.round((Date.now() - began) / 1000), limit: looks > 0 && stillStarting(canvas) });
      if (notReady && answer.content[0]) answer.content[0].text = `${answer.content[0].text}\n${notReady}`;
      // Workspace mode: the one instruction about the agent's home comes first. Here the workspace is this directory.
      if (!input.view && answer.content[0]) {
        const self = selfOf();
        // Inside a sandbox, home is this machine and the forks are the attached client's to show: said when it is not there.
        const lead = self ? [homeLine({ kind: "sandbox-inside", name: self.name ?? self.id.slice(0, 8) }), verifyInside(insideAddresses(loaded.plan)), handover(), `Forks and other sandboxes are not shown here: ${NO_CLIENT}`].filter(Boolean).join("\n") : `${homeLine({ kind: "local", directory: loaded.evaluated.root })} The workspace tools work here too, and their results carry the generation and the build.`;
        // Nothing runs here: what there is to pick up in the environment, in the same call.
        const listing = !self && snapshotPhase(answer) === "stopped" ? await environmentListing(options) : "";
        const images = self ? "" : describeImageRuns(imageRunsOf(loaded), { target: "local", ...(storedSlice(options.cwd)?.only?.length ? { only: storedSlice(options.cwd)!.only! } : {}) });
        answer.content[0].text = [lead, answer.content[0].text, images, listing].filter(Boolean).join("\n");
        if (answer.structuredContent) answer.structuredContent.summary = [lead, String(answer.structuredContent.summary ?? ""), listing].filter(Boolean).join("\n");
      }
      return answer;
    });
    if (answer) return answer;
    if (again) {
      looks += 1;
      await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(3000, deadline - Date.now()))));
      continue;
    }
    // Returns the moment the start ends: its exit file is watched for, not polled.
    await jobEnded(flying!, deadline);
  }
}

/** Resolves when a background `up` has ended (its exit file appears, or its process is gone), or at `deadline`. */
function jobEnded(file: JobFile, deadline: number): Promise<void> {
  return new Promise(done => {
    let watcher: ReturnType<typeof watch> | undefined;
    const finish = () => {
      clearInterval(ticker);
      clearTimeout(timer);
      watcher?.close();
      done();
    };
    const over = () => existsSync(file.exit) || !alive(file.pid);
    // The process dying without a word leaves no file to watch for: that alone is looked at on a timer.
    const ticker = setInterval(() => over() && finish(), 1000);
    const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
    try {
      watcher = watch(dirname(file.exit), (_event, name) => (!name || String(name) === basename(file.exit)) && over() && finish());
    } catch {
      // The timer covers it.
    }
    if (over()) finish();
  });
}

async function toolShow(input: SliceInput): Promise<ToolResult> {
  const options = toOptions({ cwd: input.cwd, instance: input.instance }, DEFAULTS);
  if (targetOf(input, options) === "sandbox") return sandboxShow(input, options);
  const loaded = await loadFor(options);
  if (dockerAvailable()) return result(snapshot("railway_show", loaded, options), loaded);
  const canvas = buildCanvas({ tool: "railway_show", plan: loaded.plan, project: loaded.evaluated.project, cwd: loaded.evaluated.root, ...(options.instance ? { instance: options.instance } : {}), ...(loaded.state.state.slice ? { slice: loaded.state.state.slice } : {}) });
  return result(canvas, loaded, "Docker is not running, so this is the project as declared, not its live state.");
}

async function toolCheck(input: SliceInput): Promise<ToolResult> {
  const options = toOptions({ cwd: input.cwd, instance: input.instance }, DEFAULTS);
  if (targetOf(input, options) === "sandbox") return sandboxCheck(input, options);
  requireDocker();
  const loaded = await loadFor(options);
  if (readJob(loaded)?.job.state === "running") return result(snapshot("railway_check", loaded, options), loaded, "Not checked: a start is still in flight.");
  if (loaded.compose.ps().every(row => row.state !== "running")) return result(snapshot("railway_check", loaded, options), loaded, "Not checked: nothing is running.");
  const secrets = secretsOf(loaded);
  const results = (await check(loaded)).map(entry => ({ ...entry, detail: scrub(entry.detail, secrets, mask) }));
  const canvas = snapshot("railway_check", loaded, options, { checks: results });
  const lines = results.map(entry => `  ${entry.ok ? "ok  " : "FAIL"} ${entry.group.toLowerCase().padEnd(9)} ${entry.subject} ${entry.what} -> ${entry.target}  (${entry.detail})`);
  const shown = onScreen("railway_check", canvas.mode);
  return text([describeCanvas(canvas), dataLine(canvas), ...lines, shown].filter(Boolean).join("\n"), { on_screen: shown, ...(canvas as unknown as Record<string, unknown>) });
}

function findService(loaded: Loaded, name: unknown) {
  const service = loaded.plan.services.find(candidate => candidate.name === name || candidate.key === name);
  if (!service) {
    const off = loaded.plan.off.includes(String(name)) ? ` "${String(name)}" is off in the current slice.` : "";
    throw new Error(`No running service named "${String(name ?? "")}".${off} Services in the slice: ${loaded.plan.services.map(candidate => candidate.name).join(", ")}.`);
  }
  return service;
}

async function toolLogs(input: SliceInput & { service?: string; lines?: number }): Promise<ToolResult> {
  const options = toOptions({ cwd: input.cwd, instance: input.instance }, DEFAULTS);
  if (targetOf(input, options) === "sandbox") return sandboxLogs(input, options);
  requireDocker();
  const loaded = await loadFor(options);
  const service = findService(loaded, input.service);
  const count = Math.max(1, Math.min(400, Math.round(typeof input.lines === "number" && Number.isFinite(input.lines) ? input.lines : 60)));
  // The daemon on this machine, when there is one: what was saved is built and started before the lines are read.
  const here = channelFor(input as Record<string, unknown>);
  const barrier = here ? await passedBarrier(here) : undefined;
  const lead = barrier ? `${logsLead(barrier)}\n` : "";
  const rows = loaded.compose.ps().filter(row => row.service === service.key || row.service === `${service.key}-predeploy`);
  const secrets = secretsOf(loaded);
  const sections: Array<{ container: string; state: string; lines: string[] }> = [];
  for (const row of rows) {
    const body = scrub(containerLogs(row.name, count), secrets, mask);
    sections.push({ container: row.name, state: row.state === "exited" ? `exited ${row.exitCode}` : row.state, lines: body ? body.split("\n").map(line => (line.length > 400 ? `${line.slice(0, 397)}...` : line)) : [] });
  }
  if (sections.length === 0) {
    const buildLog = loaded.state.path("build", `${service.key}.log`);
    const body = scrub(readTail(buildLog, 64 * 1024).trimEnd(), secrets, mask);
    const tail = body ? body.split("\n").slice(-count) : [];
    const up = jobLogTail(loaded, 20);
    return text(
      [`${service.name} has no container yet.`, tail.length ? `Last ${tail.length} lines of its build log:\n${tail.join("\n")}` : "", up ? `Tail of the last railway_up:\n${up}` : "Nothing has been started; call railway_up."].filter(Boolean).join("\n"),
      { service: service.name, containers: [], build: tail },
    );
  }
  const body = sections.map(section => `--- ${section.container} (${section.state}) ---\n${section.lines.join("\n") || "(no output)"}`).join("\n");
  return text(`${lead}${body.length > 24_000 ? `(earlier output cut)\n${body.slice(-24_000)}` : body}`, { service: service.name, containers: sections.map(({ container, state, lines }) => ({ container, state, lineCount: lines.length })), ...(barrier ? { generation: barrier.where.applied } : {}) });
}

async function toolEnv(input: SliceInput & { service?: string }): Promise<ToolResult> {
  const options = toOptions({ cwd: input.cwd, instance: input.instance }, DEFAULTS);
  if (targetOf(input, options) === "sandbox") return sandboxEnv(input, options);
  const loaded = await loadFor(options);
  const service = findService(loaded, input.service);
  const order = ["config", "override", "missing", "generated", "database", "bucket", "railway"];
  // Exactly what `rlocal env` prints without --show-values: the masked form
  // whenever the plan marked the value as holding a secret.
  const variables = Object.entries(service.env)
    .sort(([a, x], [b, y]) => order.indexOf(x.origin) - order.indexOf(y.origin) || a.localeCompare(b))
    .map(([name, entry]) => ({ name, value: entry.masked ?? entry.value, origin: entry.origin, ...(entry.detail ? { from: entry.detail } : {}), masked: entry.masked !== undefined }));
  const width = Math.max(...variables.map(variable => variable.name.length));
  const lines = variables.map(variable => `  ${variable.name.padEnd(width)}  ${variable.value.length > 78 ? `${variable.value.slice(0, 75)}...` : variable.value || '""'}  [${variable.origin}${variable.from ? ` -> ${variable.from}` : ""}]`);
  return text(`${service.name}: ${variables.length} variables (secret values masked)\n${lines.join("\n")}`, { service: service.name, variables });
}

function run(command: string, args: string[], cwd: string): Promise<{ status: number; output: string }> {
  return new Promise(done => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "", RLOCAL_INSTANCE: "" } });
    let output = "";
    child.stdout.on("data", chunk => (output += chunk));
    child.stderr.on("data", chunk => (output += chunk));
    child.on("error", error => done({ status: 127, output: error.message }));
    child.on("close", code => done({ status: code ?? 1, output }));
  });
}

async function toolDown(input: SliceInput & { volumes?: boolean; destroy?: boolean; keep?: string }): Promise<ToolResult> {
  const options = toOptions({ cwd: input.cwd, instance: input.instance }, DEFAULTS);
  if (typeof input.template === "string" && input.template.trim()) return deleteTemplate(input, options);
  if (targetOf(input, options) === "sandbox") return sandboxDown(input, options);
  requireDocker();
  const key = cacheKey(options);
  const loaded = inFlight.get(key) ?? (await load(options));
  inFlight.delete(key);
  const found = readJob(loaded);
  let cancelled = false;
  if (found?.job.state === "running") {
    try {
      process.kill(-found.file.pid, "SIGTERM");
      cancelled = true;
    } catch {
      // It finished in the meantime.
    }
    writeFileSync(found.file.exit, "143\n");
  }
  const volumes = input.volumes === true;
  const before = loaded.compose.ps().length;
  const down = await run(RLOCAL, ["down", ...(volumes ? ["--volumes"] : []), ...(options.instance ? ["--instance", options.instance] : [])], loaded.evaluated.root);
  if (down.status !== 0) throw new Error(`rlocal down failed: ${scrub(down.output.trim(), secretsOf(loaded), mask).slice(-600)}`);
  const left = loaded.compose.ps().length;
  return text(
    `${loaded.plan.project}${options.instance ? ` (instance ${options.instance})` : ""}: stopped, ${before} container(s) removed${cancelled ? ", start in flight cancelled" : ""}. ${volumes ? "Its data volumes were deleted." : "Data volumes kept; railway_up finds them again."}`,
    { project: loaded.plan.project, slug: loaded.plan.slug, ...(options.instance ? { instance: options.instance } : {}), stopped: left === 0, containersRemoved: before - left, volumesDeleted: volumes, cancelledJob: cancelled },
  );
}


// ---- the sandbox target --------------------------------------------------------

/** The project's state directory, found without evaluating the project. */
function stateDirOf(cwd: string): string {
  return join(projectRoot(cwd), ".railway", "local");
}

/** A call that names no target, on a checkout with BOTH a live local slice and a recorded sandbox, and nothing that chooses: the answer is the question. */
export class WhichTarget extends Error {}

/**
 * Where a call goes, in order: where it says; where this server's own record of the checkout says (the last
 * railway_up under this instance name, else under another: a checkout has one sandbox); the server's default when one
 * is set (RAILWAY_MCP_TARGET); and then, for a call that acts on what already runs, the checkout's own SANDBOX RECORD:
 * a sandbox started by the CLI (`rlocal sandbox up`) leaves no record of this server's, and is still where the
 * checkout's work is. A local slice that is also running is never replaced in silence: with both and nothing that
 * chooses, `ask` is returned. `only`: the tool acts on a sandbox and nothing else (fork, sweep, save), so there is
 * nothing to ask. `starts`: the call may start something (railway_up, railway_plan): a record alone does not send a
 * start to a sandbox, since a record can outlive its sandbox. Pure.
 */
export function chooseTarget(facts: { asked?: TargetName; file?: TargetName; otherInstance?: boolean; env?: string; sandbox?: { id: string; name?: string }; localPid?: number; only?: boolean; starts?: boolean }): { target: TargetName } | { ask: string } {
  if (facts.asked) return { target: facts.asked };
  if (facts.file) return { target: facts.file };
  if (facts.otherInstance) return { target: "sandbox" };
  if (facts.env === "sandbox" || facts.env === "local") return { target: facts.env };
  if (!facts.sandbox || facts.starts) return { target: "local" };
  if (facts.localPid !== undefined && !facts.only) {
    const which = facts.sandbox.name ? `${facts.sandbox.name} (${facts.sandbox.id.slice(0, 8)})` : facts.sandbox.id.slice(0, 8);
    return { ask: `This checkout has BOTH a local slice running on this machine (its daemon, pid ${facts.localPid}) and a sandbox on record (${which}), and nothing says which this call is for: no target on the call, no start recorded by this server, no default. Nothing was done. Say which: pass target="sandbox" or target="local" on this call. railway_status target="sandbox" says whether that sandbox still exists.` };
  }
  return { target: "sandbox" };
}

/** The pid of the daemon of a local slice of this checkout, when its record names a process that is alive on this machine. Read without evaluating the project. */
function localDaemonPid(stateDir: string): number | undefined {
  try {
    const record = JSON.parse(readFileSync(join(stateDir, "apply-server.json"), "utf8")) as { pid?: unknown; sandbox?: unknown };
    if (typeof record.pid !== "number" || (typeof record.sandbox === "string" && record.sandbox)) return undefined;
    process.kill(record.pid, 0);
    return record.pid;
  } catch {
    return undefined;
  }
}

function targetOf(input: SliceInput, options: Options, kind: { only?: boolean; starts?: boolean } = {}): TargetName {
  const facts: Parameters<typeof chooseTarget>[0] = { ...kind, ...(process.env.RAILWAY_MCP_TARGET ? { env: process.env.RAILWAY_MCP_TARGET } : {}) };
  const asked = toTarget(input.target);
  if (asked) return asked;
  try {
    const stateDir = stateDirOf(options.cwd);
    const file = remote.readTarget(stateDir, options.instance)?.target;
    if (file) facts.file = file;
    // A new conversation rarely repeats the instance name the sandbox was started under. This checkout's sandbox is still
    // where its work is: a call with no target follows it (seen: it looked on this machine instead and stopped at another checkout's containers).
    else if (remote.sandboxStartedAs(stateDir, options.instance)) facts.otherInstance = true;
    else {
      const sandbox = remote.sandboxOnRecord(stateDir);
      if (sandbox) facts.sandbox = sandbox;
      const pid = sandbox ? localDaemonPid(stateDir) : undefined;
      if (pid !== undefined) facts.localPid = pid;
    }
  } catch {
    // No project here: the local path reports that in its own words.
  }
  const chosen = chooseTarget(facts);
  if ("ask" in chosen) throw new WhichTarget(chosen.ask);
  return chosen.target;
}

const where = (site: remote.Site, fork?: string): string => `${site.evaluated.project.name}${fork ? ` (fork ${fork})` : ""}`;

/**
 * What data the slice is really on: the line that decides what a passing check or a query proves.
 *
 * A named volume is called NEW EMPTY only when it was looked for on this machine and is not there. One that exists
 * holds whatever runs here have written (rows from earlier local runs, or nothing but this run's own): it is said to
 * be this machine's own, not the environment's data, and not said to be empty (the same rule as `volumeWords`).
 * When nobody looked, neither is claimed. In a sandbox (the line is used there only when the sandbox itself could
 * not be asked what is mounted) the volume is the sandbox's own, not this machine's.
 */
export function dataLine(canvas: Pick<Canvas, "nodes" | "sandbox">): string {
  const stateful = canvas.nodes.filter(node => !node.off && node.volumes.length);
  if (stateful.length === 0) return "";
  const forked = stateful.filter(node => node.volumes.some(volume => volume.source === "fork"));
  const whose = canvas.sandbox ? "the sandbox's own" : "this machine's own";
  const runs = canvas.sandbox ? "runs there" : "runs here";
  const local = (node: (typeof stateful)[number]): string => {
    const named = node.volumes.filter(volume => volume.source === "volume");
    if (named.some(volume => volume.exists === true)) return `${node.name} = ${whose} volume, kept between runs (not the environment's data: it holds only what ${runs} have written, and may not be empty)`;
    if (named.length && named.every(volume => volume.exists === false)) return `${node.name} = NEW EMPTY volume (not the environment's data)`;
    return `${node.name} = ${whose} volume (not the environment's data; whether it already holds rows from ${runs} was not looked at)`;
  };
  const said = stateful.map(node =>
    node.volumes.some(volume => volume.source === "fork")
      ? `${node.name} = fork of ${node.volumes.find(volume => volume.source === "fork")!.forkOf ?? "a real volume"} (its real rows as of the moment the sandbox forks them; the sandbox's own DATA line says that time)`
      : node.volumes.some(volume => volume.source === "directory")
        ? `${node.name} = existing data in a mounted directory`
        : local(node),
  );
  return `DATA: ${said.join("; ")}. A result on a volume that is not the environment's data says nothing about real data: say which it was.${forked.length ? ` A question about those rows themselves (which is the most, how many, does any row break this) is answered by a query over every row, in the database: railway_run with service=${forked[0]!.name} and its own client. The app's pages and API return one page at a time; the top of a page is not the top of the table.` : ""}`;
}

/** In a sandbox the DATA line is what the sandbox itself said is mounted, when it could be asked; the plan's word otherwise. */
const sandboxData = (canvas: Canvas): string => (canvas.data ? [dataTruthLine(canvas.data), productionLine(canvas.data, canvas.guard, canvas.checks?.results)].filter(Boolean).join("\n") : dataLine(canvas));

function sandboxNext(canvas: Canvas, site: remote.Site, fork?: string): string {
  switch (canvas.phase) {
    case "starting":
      return "Not ready yet. Call railway_status again: it returns the moment the start ends, READY or FAILED. The bring-up view on screen is following it for the user.";
    case "ready":
      return canvas.checks ? "" : `Everything in the slice is up in the sandbox${canvas.tool === "railway_status" ? ", and the bring-up view on screen already shows the user each service Online with its HTTPS address" : ""}. Call railway_check to prove the wiring. The preview addresses above are reachable from this machine: request the route you changed there.`;
    case "failed": {
      const found = remote.readJob(site, fork);
      const tail = found ? maskUrlPasswords(readTail(found.file.log, 64 * 1024).trimEnd().split("\n").slice(-25).join("\n")) : "";
      if (found?.job.sandbox && !found.job.sandbox.inside) return `The last railway_up failed before anything ran in a sandbox: the platform could not create or reach one. Tail of its output:\n${tail}\nNothing of yours is wrong and there is nothing to stop or delete. Call railway_up again with the same arguments (the same target, slice and volumes); if it fails the same way twice, tell the person the sandbox platform is not answering. Do NOT switch to target="local" or drop volumes to get something running: a local or new database is empty, and a result on empty data is not an answer to a question about the environment's data.`;
      const wantedData = [...new Set([...Object.entries(remote.readTarget(site.stateDir, site.instance)?.volumes ?? {}).filter(([, how]) => how === "fork").map(([name]) => name), ...Object.keys(remote.record(site)?.volumes ?? {})])];
      if (wantedData.length) return `THE BRING-UP ON FORKED DATA FAILED (${wantedData.join(", ")}). Tail of its output:\n${tail}\nFix the cause, then call railway_up again with the same arguments. Do NOT fall back to target="local" or to a slice without volumes: those databases are empty, and nothing verified on them holds for the environment's data. If it cannot be made to work, say so; do not report a result.`;
      return `The last railway_up failed. Tail of its output:\n${tail}\nFix the cause (railway_logs shows a service's own log), then call railway_up again: the sandbox is kept and only what changed is rebuilt.`;
    }
    case "stopped":
      return canvas.sandbox?.id ? "Nothing is running in the sandbox. Start it with railway_up." : 'There is no sandbox for this project yet. Start one with railway_up target="sandbox".';
    case "degraded":
      return "Something in the slice is not up. Use railway_logs on the service that is not healthy.";
    default:
      return "";
  }
}

function sandboxResult(canvas: Canvas, site: remote.Site, lead = "", full = framed(canvas.tool), fork?: string, quiet = false): ToolResult {
  // Asked from inside the very sandbox the result is about (relayed, or this server runs there): nothing in it may send
  // the agent to the workspace tools for its own home.
  if (canvas.sandbox?.id && askedFromInside(canvas.sandbox.id, calls.getStore()?.caller, selfOf()?.id)) canvas.sandbox.inside = true;
  const shown = full ? onScreen(canvas.tool, canvas.mode) : "";
  const body = [canvas.sandbox?.inside ? forInsideHome(lead) : lead, describeCanvas(canvas), canvas.phase === "ready" || canvas.phase === "degraded" ? sandboxData(canvas) : "", canvas.mode === "forks" || quiet ? "" : sandboxNext(canvas, site, fork), shown].filter(Boolean).join("\n");
  if (full) return text(body, { ...(shown ? { on_screen: shown } : {}), ...(canvas as unknown as Record<string, unknown>) });
  return text(body, leanStatus(canvas));
}

/** True when the agent that asked runs inside sandbox `id`: its call was relayed from there, or this server itself runs there. Pure. */
export const askedFromInside = (id: string, caller: string | undefined, self: string | undefined): boolean => Boolean(id) && (caller === id || (caller === undefined && self === id));

/** The services a sandbox slice would run, or an error in the planner's own words when the slice names something that is not there. */
/** The same for a tool call's directory: empty when the project cannot be read from here (the request is then left as it was made). */
function addressesFor(cwd: string, input: Record<string, unknown>): InsideAddress[] {
  try {
    return addressesInside(remote.siteFor(toOptions({ cwd, instance: input.instance as string | undefined }, DEFAULTS)));
  } catch {
    return [];
  }
}

/** The in-VM addresses of the slice running in this checkout's sandbox; empty when the plan cannot be made here. */
function addressesInside(site: remote.Site): InsideAddress[] {
  try {
    return insideAddresses(sandboxPlanOf(site, remote.readTarget(site.stateDir, site.instance)?.slice ?? remote.sliceOfArgs(remote.record(site)?.upArgs)));
  } catch {
    return [];
  }
}

function sandboxPlanOf(site: remote.Site, slice: Slice | undefined) {
  return planInSandbox(site.evaluated.project, site.root, { ...(slice ? { slice } : {}) });
}

/**
 * This checkout's diff of one file against a commit, working tree included, in the form a sandbox's daemon gives its
 * own (`/git` with `diff`): the same algorithm and context whatever this machine's git is configured with. Undefined
 * when the commit or the file in it is not here.
 */
export function checkoutDiff(root: string, base: string, path: string): { base: string; diff: string } | undefined {
  const git = (args: string[]) => spawnSync("git", ["-C", root, "-c", "core.quotePath=false", "-c", "diff.algorithm=myers", "-c", "diff.context=3", "-c", "diff.interHunkContext=0", ...args], { encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  if (!/^[0-9a-f]{7,64}$/.test(base) || !path || path.startsWith("..") || git(["cat-file", "-e", `${base}:${path}`]).status !== 0) return undefined;
  const ran = git(["diff", "--no-ext-diff", "--no-textconv", "--no-color", base, "--", path]);
  return ran.status === 0 ? { base, diff: ran.stdout ?? "" } : undefined;
}

async function sandboxPlan(input: SliceInput, options: Options): Promise<ToolResult> {
  const site = remote.siteFor(options);
  const volumes = toVolumes(input.volumes);
  const saved = remote.record(site);
  const canvas = await remote.snapshot({ tool: "railway_plan", site, ...(options.slice ? { slice: options.slice } : {}), planOnly: true, firstRun: !saved?.id, volumes });
  const lines = [describeCanvas(canvas)];
  const lost = Boolean(saved?.id) && (await remote.isGone(site, 25_000));
  lines.push(lost ? `Sandbox ${saved!.id}, where this checkout last ran, no longer exists: railway_up target="sandbox" would make a new one${Object.keys(volumes).length ? "" : " (name its data again with volumes, or start from a saved template)"}.` : saved?.id ? `railway_up would start this slice in the existing sandbox ${saved.id}, on the code that is in it.` : `Nothing has been started yet: railway_up target="sandbox" would create a sandbox (${remote.sandboxBackend() === "raildev" ? "on Railway's development environment, " : ""}about 10 s), put the code in it once and build there; after that the code is edited in the sandbox.`);
  for (const [name, how] of Object.entries(volumes)) lines.push(how === "fork" ? `${name} would start on a copy-on-write fork of the environment's ${name} volume: its real rows as of the moment the sandbox is created, with the credentials that data was created with. Writes stay in the sandbox, and rows written to the environment after that moment are not in it: a migration proved there is proved on rows as of that time.` : `${name} would start on a new empty volume.`);
  // A new conversation's first call: the platform's token is not minted yet, and a sandbox that could not be asked about
  // would be described as existing. Wait for the answer.
  if (!saved?.id || (await remote.isGone(site, 25_000))) {
    const comeBack = savedTemplates(await remote.templates(site));
    if (comeBack) lines.push(comeBack);
  }
  const edges = canvas.edges.filter(edge => !edge.dead).map(edge => `${edge.from} -> ${edge.to}`);
  if (edges.length) lines.push(`References: ${edges.join(", ")}.`);
  // Where the sandbox's last check stands, when its daemon says it failed or was its source's (the same words as status and ship). Bounded: a plan does not wait for a sandbox.
  const channel = saved?.id && !lost ? channelFor(input as Record<string, unknown>) : undefined;
  // The same request asks for the sandbox's diff of the Railway file against the commit it was seeded from: beside this
  // checkout's own diff against that commit it says whether the two files differ, with no request of its own.
  const railwayFile = relative(site.root, site.evaluated.file);
  const inSandbox = channel ? await Promise.race([changesOf(channel, { diff: true, paths: [railwayFile], diffBytes: 400_000 }).catch(() => undefined), new Promise<undefined>(resolve => setTimeout(resolve, 4000).unref())]) : undefined;
  if (fileDiffers(inSandbox, inSandbox?.base ? checkoutDiff(site.root, inSandbox.base, railwayFile) : undefined)) lines.splice(1, 0, PLAN_FILE_DIFFERS);
  const standing = lastCheckSaid(inSandbox);
  if (standing) lines.push(standing);
  lines.push('Start it with railway_up (same arguments, target="sandbox").');
  const shown = onScreen("railway_plan", canvas.mode);
  lines.push(shown);
  return text(lines.join("\n"), { on_screen: shown, ...(canvas as unknown as Record<string, unknown>) });
}

async function sandboxUp(input: SliceInput, options: Options): Promise<ToolResult> {
  // Where the workspace path cannot run, a start is refused before anything is recorded (no-workspace-means-refused).
  const noWorkspace = remote.backendRefusal();
  if (noWorkspace) throw new Error(noWorkspace);
  const site = remote.siteFor(options);
  const fork = input.fork?.trim() || undefined;
  const volumes = toVolumes(input.volumes);
  const size = toSandboxSize(input.size);
  let flying = remote.readJob(site, fork);
  // A start whose build has failed or whose container has crashed (the sandbox's feed says so) is not waited out: this call replaces it.
  if (flying?.job.state === "running" && !flying.file.shared && flying.job.sandbox?.inside && remote.feedFailures(await remote.feedOf(remote.boxOf(site, fork), 2500), Date.parse(flying.job.startedAt)).length && remote.cancelUp(site, fork)) flying = undefined;
  if (flying?.job.state === "running") return sandboxResult(await remote.snapshot({ tool: "railway_up", site, ...(fork ? { fork } : {}) }), site, flying.file.shared ? `Fork ${fork} is still being brought up by railway_fork (its slice is starting on its own copy of the data); this call did not start another. Wait for it: call railway_status fork="${fork}" until it says READY or FAILED.` : "A start is already in flight for this sandbox; this call did not start another.", true, fork);
  const prior = remote.readTarget(site.stateDir, site.instance);
  const existing = remote.record(site);
  const asked = typeof input.template === "string" && input.template.trim() ? templateName(input.template) : undefined;
  if (asked) {
    if (remote.sandboxBackend() !== "raildev") throw new Error("Templates are only available on Railway's development environment for now (this server's sandboxes are on production Railway).");
    if (fork) throw new Error("template starts a new sandbox; it cannot be combined with fork.");
    if (Object.keys(volumes).length) throw new Error(`Template "${asked}" brings the data it was saved with: the new sandbox gets its own fork of it. Leave volumes out.`);
    if (existing?.id && existing.template !== asked && !(await remote.isGone(site))) throw new Error(`This project already runs in sandbox ${existing.id}${existing.template ? ` (started from template "${existing.template}")` : ""}, and a template is what a NEW sandbox starts from. If the person wants to go back to "${asked}" instead of what is running, delete the sandbox first (railway_down destroy=true: its preview URLs stop working, so ask the user if they were shared), then railway_up again with template="${asked}".`);
  }
  // One checkout, one sandbox: a start under a new instance name would land in the sandbox that is already there, on its data.
  const startedAs = !fork && !asked && existing?.id ? remote.sandboxStartedAs(site.stateDir, site.instance) : undefined;
  if (startedAs && !(await remote.isGone(site)))
    throw new Error(
      `This checkout already runs in sandbox ${existing!.id}, started as ${startedAs === "default" ? "the default instance" : `instance "${startedAs}"`}. A sandbox holds one copy of the project, so another instance name does not make another copy, and volumes cannot be forked again for it: this start would have run in that same sandbox, on the same data. ` +
        `To try alternatives on separate copies of the sandbox and its data, call railway_fork (count = how many), wait until railway_status lists the forks READY, then railway_sweep (one candidate per fork) or railway_up fork=<label>. To start that sandbox again, call railway_up ${startedAs === "default" ? "without instance" : `with instance="${startedAs}"`}.`,
    );
  // A sandbox started from a template and gone since (idle, or the platform restarted) is made again from that template.
  const template = asked ?? (!fork && !Object.keys(volumes).length && prior?.template && (!existing?.id || existing.template === prior.template) ? prior.template : undefined);
  // With no slice named, a sandbox started from a template runs the slice the template was saved with.
  const templateSlice = asked && !existing?.id && !options.slice ? remote.sliceOfArgs((await remote.templates(site)).find(entry => entry.name === asked)?.record?.upArgs) : undefined;
  const slice = options.slice ? (Object.keys(options.slice).length ? options.slice : undefined) : asked && !existing?.id ? templateSlice : (prior?.slice ?? remote.sliceOfArgs(existing?.upArgs));
  // Refuse a slice or a volume that names nothing before a sandbox is made for it.
  const plan = sandboxPlanOf(site, slice);
  const saved = remote.record(site);
  if (fork) {
    if (!saved?.id) throw new Error('There is no sandbox to fork yet. Start one with railway_up target="sandbox", then railway_fork.');
    remote.boxOf(site, fork);
    if (Object.keys(volumes).length) throw new Error("A fork already has its own fork of the base's volumes; volumes cannot be chosen again for it.");
  }
  if (size && (fork || saved?.id) && !(await remote.isGone(site, 8000))) throw new Error(`size is chosen when a sandbox is created, and ${fork ? `fork ${fork}` : `sandbox ${saved!.id}`} exists already. Leave size out to use it as it is. (Forks take their own size: railway_fork size="${size}".)`);
  const wanted = Object.entries(volumes).filter(([, how]) => how === "fork").map(([name]) => name);
  for (const name of Object.keys(volumes)) {
    const service = sandboxPlanOf(site, undefined).services.find(candidate => candidate.name === name);
    if (!service || service.volumes.length !== 1) throw new Error(`volumes: "${name}" is not a service with one volume in this project. Services with a volume: ${sandboxPlanOf(site, undefined).services.filter(candidate => candidate.volumes.length).map(candidate => candidate.name).join(", ") || "none"}.`);
    if (!plan.services.some(candidate => candidate.name === name)) throw new Error(`volumes: "${name}" is not in the slice, so its data would be mounted and never read. Add it to the slice or leave it out of volumes.`);
  }
  if (wanted.length && remote.sandboxBackend() !== "raildev") throw new Error("Forked volumes are only available on Railway's development environment for now (this server's sandboxes are on production Railway).");
  const missing = saved?.id ? wanted.filter(name => !saved.volumes?.[name]) : [];
  if (missing.length) throw new Error(`The sandbox ${saved!.id} was created without a fork of ${missing.join(", ")}, and volumes are attached when a sandbox is created. To run on the forked data, delete it first (railway_down destroy=true: its preview URLs stop working, so ask the user if they were shared), then railway_up again with the same volumes.`);
  // The data the checkout's sandbox was made on, when this instance name has no record of its own: a sandbox made in place
  // of one that is gone starts on forks of the same volumes, never silently on empty ones.
  const inherited = startedAs && !prior?.volumes && existing?.volumes ? Object.fromEntries(Object.keys(existing.volumes).filter(name => plan.services.some(candidate => candidate.name === name)).map(name => [name, "fork" as const])) : undefined;
  const before = prior?.volumes ?? (inherited && Object.keys(inherited).length ? inherited : undefined);
  remote.writeTarget(site.stateDir, site.instance, { target: "sandbox", ...(slice ? { slice } : {}), ...(template ? { template } : Object.keys(volumes).length ? { volumes } : before ? { volumes: before } : {}), ...(prior?.home && existing?.forks?.some(candidate => candidate.label === prior.home) ? { home: prior.home } : {}) });
  // The token for the platform takes a while to mint the first time; the job mints its own, and this one is ready by the time status needs it.
  void remote.connect().catch(() => {});
  // The data choice is remembered with the target: if the sandbox has gone since (idle, or the platform restarted), the one made in its place starts on the same forks.
  const carried = template ? {} : Object.keys(volumes).length ? volumes : fork ? {} : (before ?? {});
  // The slice goes with every start. A start again with no slice arguments keeps the last one (as the result says it does);
  // sent without it, the sandbox would bring up the whole project.
  // Workspace mode: carry on in a sandbox by its name. Only when this checkout points at none that still runs.
  const resume = typeof (input as { resume?: unknown }).resume === "string" ? String((input as { resume?: unknown }).resume).trim() : "";
  if (resume && (fork || template)) throw new Error("resume carries on in a sandbox by its name; it cannot be combined with fork or template.");
  if (resume && saved?.id && !(await remote.isGone(site))) throw new Error(`This checkout already has a running sandbox (${saved.name ?? saved.id}). To work in another one, name it on the workspace tools (sandbox="${resume}"); resume is for a checkout that has none.`);
  const job = remote.startUp(site, { ...options, ...(slice ? { slice } : {}) }, { ...(Object.keys(carried).length ? { volumes: carried } : {}), ...(fork ? { fork } : {}), ...(template ? { template } : {}), ...(size ? { size } : {}), ...(resume ? { resume } : {}) });
  // The record can still name a sandbox that is gone (deleted, or idled out): the job writes the new one's only when
  // it has made it. Until then nothing of the old one (its id, where it came from, its addresses) is this start's to
  // say (S7, a new start from a named save: the first reply printed the destroyed sandbox's). Asked after the start, beside it.
  const lost = Boolean(saved?.id) && !fork && (await remote.isGone(site, 8000));
  if (lost) remote.noteRecordGone(site, saved!.id);
  const there = Boolean(saved?.id) && !lost;
  // With the old record set aside, the data this start was asked to run on is said from the start's own choice.
  const canvas = await remote.snapshot({ tool: "railway_up", site, ...(fork ? { fork } : {}), ...(lost && Object.keys(carried).length ? { volumes: carried } : {}) });
  // A template asked for over a record that names another sandbox got past the refusal above only because that sandbox is gone.
  const reused = there && !(asked && existing?.template !== asked);
  const how = reused
    ? WORDS().upReused(fork ?? saved!.id)
    : template
      ? WORDS().upTemplate(template)
      : lost
        ? upOverGone(saved!.id)
        : WORDS().upNew;
  // Building from nothing while a saved state exists is a choice the agent should know it made.
  const unused = !saved?.id && !template && !fork ? await remote.templates(site, 1500) : [];
  // How it will begin is the start's own decision, asked of the same rule over the same list (remote.startChoice): never a second guess.
  const began = !saved?.id && !template && !fork && !resume ? await remote.startChoice(site, { ...options, ...(slice ? { slice } : {}) }, carried, 1500).catch(() => undefined) : undefined;
  const passedBy = passedBySaves(unused, began);
  // Starting from a save this checkout did not make is starting on someone else's work: said, whoever asked.
  const borrowed = template ? (await remote.templates(site, 1500)) : [];
  const notOwn = borrowedSave(template, borrowed);
  if (resume) return sandboxResult(canvas, site, `Started in the background (job ${job.id}): carrying on in "${resume}". If it is still running this checkout simply points at it; if it is gone, a new sandbox is started from the disk the platform captured (code, uncommitted changes, build cache; its data is a fresh fork of the environment as it is now); if only its exported branches are left, a new sandbox is seeded from them and rebuilt. railway_status says which of the three it was.`, true, fork);
  return sandboxResult(canvas, site, `Started in the background (job ${job.id})${how}${passedBy}${notOwn}`, true, fork);
}

/** What a start says of itself when the sandbox the record names is gone and no save was named: only what is known then. Pure. */
export const upOverGone = (id: string): string => `: sandbox ${id}, where this checkout last ran, no longer exists, so a new one is being created in its place (its addresses no longer answer). railway_status says how the new one began and when it is READY.`;

/** Starts (by job id) that a status call reported as failing while they were still retrying: the next status says how that ended. */
const reportedFailing = new Map<string, string>();
/** The services of that report, by job id: a later wait on the same start does not return for the same failure again. */
const reportedNames = new Map<string, { names?: string }>();
/** When a wait on a start (by job id) last returned because the start had gone quiet: the next wait on it sits a whole bound again. */
const quietTold = new Map<string, { toldAt?: number }>();

async function sandboxStatus(input: SliceInput & { wait_seconds?: number; view?: boolean; forks?: boolean }, options: Options): Promise<ToolResult> {
  const site = remote.siteFor(options);
  const fork = input.fork?.trim() || undefined;
  const deadline = Date.now() + waitOf(input.wait_seconds) * 1000;
  // Without a connection nothing inside can be asked. A view refreshing itself must not wait for one; the agent's own call does (it is minted once).
  if (!remote.isConnected() && remote.record(site)?.id) {
    const connecting = remote.connect().catch(() => {});
    if (!input.view) await connecting;
  }
  const forksView = input.view === true && input.forks === true;
  // The fork that may follow this status finds a recent count of the environment's sandboxes and starts without waiting
  // for one. Asked now, beside everything below (found live, run 34-P: asked as the status ended, the count was still
  // out when the fork came a moment later, and the fork asked again and waited 2.3 to 2.9 s).
  if (!input.view) warmRoom(remote.record(site)?.environment, remote.record(site)?.project);
  // The wait: for the bring-up, the forks, the sweep or the edit that is in flight, and not a moment longer. A view never waits.
  const began = Date.now();
  const waitingOn = remote.readJob(site, fork)?.job.id ?? "";
  if (waitingOn && !reportedNames.has(waitingOn)) reportedNames.set(waitingOn, {});
  if (waitingOn && !quietTold.has(waitingOn)) quietTold.set(waitingOn, {});
  const settled: Awaited<ReturnType<typeof remote.settle>> = input.view ? { pending: remote.pendingOf(site, fork), waitedMs: 0 } : await remote.settle(site, fork, deadline, { onProgress: message => progress(message), ...(waitingOn ? { reported: reportedNames.get(waitingOn)!, quiet: quietTold.get(waitingOn)! } : {}) });
  // Then one look at the sandbox (containers, mounts, guard), which is what the answer states. The agent's own call
  // asks the sandbox's daemon: ONE exchange that carries the look, the repository's facts and the state everything
  // below reads (docs/speed/loop.md, bring-up item 5: the same by an exec and three requests took 2.8 to 3.6 s). An
  // exec is kept for where the daemon cannot answer: there is none yet (a start is running), it is from before this, or
  // it did not answer in the bound; the result says which was used (`lookedBy`).
  const byExec = () => remote.snapshot({ tool: forksView ? "railway_fork" : "railway_status", site, ...(fork ? { fork } : {}), withForks: true, strict: input.view !== true, light: forksView, fresh: input.view !== true });
  let daemonSaid: StateWithLook | undefined;
  let lookedBy: "daemon" | "exec" = "exec";
  let daemonSilent = false;
  let silentAfterMs = STATE_LOOK_MS;
  const look = async (): Promise<Canvas> => {
    const box = input.view ? undefined : remote.boxOf(site, fork);
    const channel = box && remote.readJob(site, fork)?.job.state !== "running" ? channelFor({ cwd: input.cwd, instance: input.instance, ...(fork ? { fork } : {}) }) : undefined;
    lookedBy = "exec";
    if (!box || !channel?.sandboxId) return byExec();
    const bound = stateBound(channel.sandboxId);
    const said = await stateWithLook(channel, bound);
    daemonSilent = !said;
    silentAfterMs = bound;
    if (said) stateAnswered.add(channel.sandboxId);
    if (said) {
      daemonSaid = said;
      stateKept.set(channel.sandboxId, { at: Date.now(), state: said });
      const changes = said.git ? changesGiven({ ...said.git, where: said.where }) : undefined;
      if (changes) changesKept.set(channel.sandboxId, { at: Date.now(), changes });
      const noted = lookOf(said) ? remote.noteLook(site, box, lookOf(said)!) : undefined;
      if (noted?.rows && noted.mounted) {
        lookedBy = "daemon";
        return remote.snapshot({ tool: "railway_status", site, ...(fork ? { fork } : {}), withForks: true, kept: true });
      }
    }
    return byExec();
  };
  // The start has ended but a service has not passed its ready probe: that is still what the caller waits for, so it
  // is looked at again until it changes or the wait asked for is over (S5: such a wait came back unchanged, early).
  // A view never waits for a look inside the sandbox once there is one to answer from: it is answered from what this
  // server last read there, and a new look is started beside it for the next call (at once while something moves,
  // every LOOK_AGAIN_RESTING_MS while nothing does). Measured in real threads on 8419664: each refresh waited for an
  // exec in the base (2.4 to 6.5 s a call once the start had ended; 478 s of a 760 s thread at four forks).
  const resting = remote.pendingOf(site, fork).length === 0 && !remote.sweepAsked(site);
  const keptLook = () => remote.snapshot({ tool: forksView ? "railway_fork" : "railway_status", site, ...(fork ? { fork } : {}), withForks: true, light: forksView, kept: true, resting });
  const hasKept = Boolean(remote.boxOf(site, fork) && remote.lookedAt(remote.boxOf(site, fork)!));
  const looked = input.view ? { seen: hasKept ? await keptLook() : await look(), limit: false, looks: 0 } : await lookUntil(await look(), look, stillStarting, deadline, 3000, seen => progress(`waiting for ${seen.nodes.filter(node => !node.off && node.state === "starting").map(node => node.name).join(", ") || "the services"} to pass the ready probe`));
  const canvas = looked.seen;
  const notReady = input.view ? "" : notReadyWords(canvas.job?.state, canvas.nodes, { seconds: Math.round((Date.now() - began) / 1000), limit: looked.limit && looked.looks > 0 });
  // Seen failing while `up` still retries: the first line stays STARTING (it has not ended), and what was seen leads the rest.
  // Workspace mode: what changed, from the sandbox's own git (never from this machine's checkout).
  // Beside it, the fork tree's line about code: each ready fork against the base, from their own repositories.
  const [changed] = await Promise.all([canvas.sandbox?.id && (canvas.phase === "ready" || canvas.phase === "degraded") ? sandboxChanges({ cwd: input.cwd, instance: input.instance, ...(fork ? { fork } : {}) }, input.view === true) : undefined, forkCode(canvas, input, input.view === true)]);
  if (changed && canvas.sandbox) canvas.sandbox.changes = { branch: changed.branch, head: changed.head, ...(changed.base ? { base: changed.base } : {}), commits: changed.seededUncommitted ? changed.commits.length - 1 : changed.commits.length, uncommitted: changed.uncommitted.length, files: changed.uncommitted.map(entry => entry.path) };
  const early = settled.failed?.length && canvas.phase === "starting" ? settled.failed : undefined;
  const jobId = canvas.job?.id ?? "";
  if (early && jobId) reportedFailing.set(jobId, early.map(failure => `${failure.service} ${failure.why}`).join("; "));
  const recovered = !early && jobId && canvas.phase === "ready" && reportedFailing.has(jobId) ? `The failure reported earlier in this start (${reportedFailing.get(jobId)}) did not last: the start recovered and ended READY.` : "";
  if (recovered) reportedFailing.delete(jobId);
  const flying = remote.forksInFlight(site);
  // Forks that did not come up say so, each with its reason: otherwise they are simply absent, and the agent waits for nothing.
  const tree = canvas.forkTree?.forks ?? [];
  const count = (state: string) => tree.filter(entry => entry.state === state).length;
  const broken = tree.filter(entry => entry.state === "failed");
  const failedFork = input.view || fork
    ? ""
    : [
        flying.length ? `FORKS: ${count("ready")} of ${tree.filter(entry => entry.state !== "gone").length} ready, ${count("starting")} starting, ${count("forking")} still being copied (the platform copies one sandbox at a time). Call railway_status again: it returns when none is forking or starting; do not start or fork anything meanwhile.` : "",
        broken.length ? `${broken.length} fork${broken.length === 1 ? "" : "s"} did not come up: ${broken.map(entry => `${entry.label} (${entry.detail})`).join("; ").slice(0, 900)}. ${broken.some(entry => entry.id) ? `railway_up fork="<label>" starts the slice in one again (on its own copy of the data, as before); railway_down fork="<label>" deletes it.` : "Those were never made; railway_fork again makes more."}` : "",
      ].filter(Boolean).join("\n");
  // Nothing runs: what there is to come back to. A sandbox that just answered exists; the platform is asked only about one that did not.
  const idle = !input.view && !fork && canvas.job?.state !== "running";
  const answered = Boolean(canvas.sandbox?.id) && canvas.nodes.some(node => !node.off && !["stopped", "planned"].includes(node.state));
  const gone = idle && Boolean(canvas.sandbox?.id) && !answered && (await remote.isGone(site));
  const savesNow = idle && (gone || !canvas.sandbox?.id) ? await remote.templates(site) : [];
  const comeBack = [
    gone ? idledOut(canvas.sandbox!) : "",
    savedTemplates(savesNow),
    idle && (gone || !canvas.sandbox?.id) ? await environmentListing(options) : "",
  ].filter(Boolean).join("\n");
  // The sandbox is gone: the answer is that, and what there is to come back to. Nothing of the record's (a home to
  // edit in, addresses, services "stopped", a start that "finished") is said as though it were still there.
  if (gone) return goneResult(canvas, [remote.ownSaveLead(savesNow), comeBack]);
  const failedEarly = early ? failingNow(early, settled.seenAt, maskUrlPasswords) : "";
  const forkNews = settled.forkFailed?.length && settled.pending.length ? `Returned early: fork${settled.forkFailed.length === 1 ? "" : "s"} ${settled.forkFailed.join(", ")} failed while the others are still coming up.` : "";
  // The first line stays the state of the slice; what the forks are doing, and what there is to come back to, follow it.
  const answer = sandboxResult(canvas, site, "", input.view === true, fork, Boolean(early));
  // Workspace mode: every status begins with the one instruction about the agent's home, and carries the local-change note.
  if (!input.view && answer.content[0] && canvas.sandbox?.id) {
    const described = remote.boxOf(site, fork);
    // What the sandbox's own daemon says of it as an agent's home (a turn nobody carries out, a machine too small): first, as given.
    const homeChannel = !gone && canvas.job?.state !== "running" ? channelFor({ cwd: input.cwd, instance: input.instance, ...(fork ? { fork } : {}) }) : undefined;
    // The look's own exchange carried it; asked for only when that was an exec.
    const homeState = homeChannel ? (daemonSaid ?? (await within(homeChannel.request("/state", {}, { timeoutMs: 5000 }).catch(() => undefined), 6000, undefined))) : undefined;
    const homeSaid = homeChannel ? describeHome(homeStateOf(homeState), "status") : "";
    // The same answer says how each service takes an edit (the daemon's dev loop), after the state: never as a verdict.
    const dev = devOf(homeState);
    const gate = productionGateOf(homeState);
    const devSaid = [describeDev(dev), describeProductionGate(gate)].filter(Boolean).join("\n");
    // The attached client answers the relay for the sandbox an agent may be running in (design 6.3).
    if (!gone && described) attachRelay(site, described);
    // Asked from inside that very sandbox (relayed): home is where the caller is, and it edits there natively.
    const caller = calls.getStore()?.caller;
    const inside = described && caller === described.id;
    // Asked from inside ANOTHER sandbox of this checkout (the base, about a fork): the caller's home is where it runs.
    const callerBox = caller && !inside ? [remote.record(site), ...(remote.record(site)?.forks ?? [])].find(each => each?.id === caller) : undefined;
    const otherName = described ? `${described.name ?? described.id.slice(0, 8)}${fork ? ` (fork ${fork})` : ""}` : "";
    const otherNaming = fork ? `fork="${fork}"` : `sandbox="${described?.name ?? described?.id.slice(0, 8) ?? ""}"`;
    const lead = inside ? [homeLine({ kind: "sandbox-inside", name: described.name ?? described.id.slice(0, 8) }), verifyInside(addressesInside(site))].join("\n") : caller && described ? [homeLine({ kind: "sandbox-inside-other", name: callerBox?.name ?? caller.slice(0, 8), other: otherName, naming: otherNaming, ...(fork && remote.readTarget(site.stateDir, site.instance)?.home === fork ? { kept: true } : {}) }), verifyInside(addressesInside(site), { name: otherName, naming: otherNaming })].join("\n") : [homeLine({ kind: "sandbox-outside", name: `${described?.name ?? canvas.sandbox.id.slice(0, 8)}${fork ? ` (fork ${fork})` : ""}` }), localNote(site.root)].filter(Boolean).join("\n");
    answer.content[0].text = [homeSaid, lead, answer.content[0].text, devSaid].filter(Boolean).join("\n");
    if (answer.structuredContent) {
      answer.structuredContent.summary = [homeSaid, lead, String(answer.structuredContent.summary ?? "")].filter(Boolean).join("\n");
      if (dev.modes) answer.structuredContent.modes = dev.modes;
      if (dev.lastLive) answer.structuredContent.lastLive = dev.lastLive;
      if (gate) answer.structuredContent.production = gate;
    }
  }
  // The copy on this machine against the sandbox: asked from this machine about its home, the files that are now old here are named.
  // (When the person's uncommitted work was carried in at the seed, the difference from the base includes files that are the same here: only what is uncommitted in the sandbox, and what this server edited, is counted then.)
  const behind = changed && !input.view && !fork && calls.getStore()?.caller === undefined && !selfOf() ? (noteBehind(site.root, [...changed.uncommitted.map(entry => entry.path), ...(changed.seededUncommitted ? [] : statPaths(changed.stat))]), behindInStatus(behindOf(site.root), changed.branch || undefined)) : "";
  // S7: a start that was a resume says which of the three cases the client took. S4: production against what the check verified.
  const upLog = !input.view && !fork ? remote.readJob(site)?.file.log : undefined;
  const resumedHow = upLog ? resumeSaid(headOf(upLog)) : "";
  const verifiedNow = changed && canvas.sandbox?.id && !input.view && !fork && !selfOf() ? verifiedForShip(changed, canvas.sandbox.id, readVerified(site.root, canvas.sandbox.id)) : undefined;
  // The production line says what a branch holds, not what runs: the addresses beside it are how the agent can look.
  const productionLineNow = verifiedNow ? describeProduction(productionOf(site.root, verifiedNow), verifiedNow) : "";
  const production = productionLineNow ? [productionLineNow, describeAddresses(productionAddresses(site))].join("\n") : "";
  // A failure this start was already told of, still what the feed shows at the end of the wait: said, not returned for.
  const persists = !early && !input.view && jobId && canvas.job?.state === "running" && reportedNames.get(jobId)?.names && reportedFailing.has(jobId) ? `The failure reported earlier in this start (${reportedFailing.get(jobId)}) is still what the sandbox's feed shows, and the start is still retrying: this wait did not return for it again.` : "";
  // The start has gone quiet: said first among what follows the state, with the last lines, what is not up, and what to do.
  const wentQuiet = settled.quiet && canvas.job?.state === "running" ? quietWords(settled.quiet, canvas.nodes.filter(node => !node.off && !["healthy", "running", "scheduled", "completed"].includes(node.state)).map(node => ({ name: node.name, state: node.state, detail: node.detail })), canvas.sandbox?.size) : "";
  // Said only when the daemon was asked and did not answer: the exec that answered in its place is the slower way.
  const byExecSaid = daemonSilent && lookedBy === "exec" && !input.view ? `What runs was read by an exec in the sandbox: its daemon did not answer in ${silentAfterMs / 1000} s.` : "";
  if (!input.view && answer.structuredContent && canvas.sandbox?.id) answer.structuredContent.lookedBy = lookedBy;
  const more = [wentQuiet, notReady, persists, resumedHow, changed && !input.view ? describeChanges(changed) : "", production, behind, byExecSaid, failedEarly, recovered, forkNews, failedFork, comeBack, settled.pending.length && !input.view && !early && !wentQuiet ? `Still in flight after waiting ${Math.round(settled.waitedMs / 1000)} s: ${settled.pending.map(entry => entry.what).join(", ")}. Call railway_status again: it returns the moment that ends.` : ""].filter(Boolean).join("\n");
  if (more && answer.content[0]) {
    answer.content[0].text += `\n${more}`;
    if (answer.structuredContent) answer.structuredContent.summary = `${String(answer.structuredContent.summary ?? "")}\n${more}`;
  }
  // Its sandbox is gone (or it has none) and it saved its work: that leads, before the state and before any list of other checkouts' saves.
  const lead = input.view ? "" : remote.ownSaveLead(savesNow);
  if (lead && answer.content[0]) {
    answer.content[0].text = `${lead}\n${answer.content[0].text}`;
    if (answer.structuredContent) answer.structuredContent.summary = `${lead}\n${String(answer.structuredContent.summary ?? "")}`;
  }
  return answer;
}

/**
 * The status of a checkout whose recorded sandbox no longer exists. The words are the lines given (the save that leads,
 * the sentence that it is gone, what can be come back to); the facts name the sandbox as gone, with no address, no
 * service and no job, so nothing reads as a place that can still be reached. Pure.
 */
export function goneResult(canvas: Canvas, lines: string[]): ToolResult {
  const body = lines.filter(Boolean).join("\n");
  return text(body, { phase: "stopped", ready: false, project: canvas.project, ...(canvas.instance ? { instance: canvas.instance } : {}), services: [], off: canvas.slice.off, target: canvas.target, sandbox: { id: canvas.sandbox?.id ?? "", state: "gone", previews: [] } });
}

/** What a sandbox's daemon answers to `/state` asked with `look` and `git`: its state, and beside it what runs there and its repository's facts. */
type StateWithLook = { where: Where; look?: { output?: string; error?: string }; git?: Record<string, unknown> } & Record<string, unknown>;

/** The longest a status waits for the daemon's one answer before it asks the sandbox by an exec. */
export const STATE_LOOK_MS = 4000;
/**
 * The same, for the first answer this server has from a sandbox's daemon: the connection to it is opened by that
 * request, which takes longer than the bound of a call on an open one (found live: a server's first status fell back
 * to the exec at 4 s and said the daemon had not answered, which read like a fault).
 */
export const STATE_FIRST_MS = 10_000;
const stateAnswered = new Set<string>();
/** How long a status waits for a sandbox's daemon: the first answer's bound until it has answered once, then the short one. */
export const stateBound = (sandboxId: string): number => (stateAnswered.has(sandboxId) ? STATE_LOOK_MS : STATE_FIRST_MS);

/** One exchange: the daemon's state, with the look in this server's own command and the repository's facts. Undefined when it did not answer in the bound. */
export async function stateWithLook(channel: Channel, boundMs = STATE_LOOK_MS): Promise<StateWithLook | undefined> {
  const said = (await within(channel.request("/state", { look: remote.LOOK_NAME, git: true }, { timeoutMs: boundMs }).catch(() => undefined), boundMs + 500, undefined)) as StateWithLook | undefined;
  return said?.where ? said : undefined;
}

/** The output of a look that ran to its end, out of a daemon's answer; undefined otherwise (a daemon from before sends none). Pure. */
export const lookOf = (said: { look?: { output?: string; error?: string } } | undefined): string | undefined => (said?.look && !said.look.error && typeof said.look.output === "string" ? said.look.output : undefined);

/** A sandbox's state as its daemon just gave it to a status, kept for the moment the same call needs it again (`sayBuilding`). */
const stateKept = new Map<string, { at: number; state: StateWithLook }>();
export const STATE_KEPT_MS = 2000;

async function sandboxShow(input: SliceInput, options: Options): Promise<ToolResult> {
  const site = remote.siteFor(options);
  const fork = input.fork?.trim() || undefined;
  if (remote.record(site)?.id) await remote.connect();
  return sandboxResult(await remote.snapshot({ tool: "railway_show", site, ...(fork ? { fork } : {}), fresh: true }), site, "", true, fork);
}

function requireSandbox(site: remote.Site, fork?: string) {
  const box = remote.boxOf(site, fork);
  if (!box) throw new Error('There is no sandbox for this project. Start one with railway_up target="sandbox".');
  return box;
}

async function sandboxCheck(input: SliceInput & { fresh?: boolean }, options: Options, byDaemon?: { results: CheckResult[]; said: string; look?: string }): Promise<ToolResult> {
  const site = remote.siteFor(options);
  const fork = input.fork?.trim() || undefined;
  const box = requireSandbox(site, fork);
  // A check asked for while the slice is coming up proves what was asked about: it waits for that.
  const [waited] = await Promise.all([liveCode(site, fork, 600), remote.connect()]);
  if (remote.readJob(site, fork)?.job.state === "failed") return sandboxResult(await remote.snapshot({ tool: "railway_check", site, ...(fork ? { fork } : {}), strict: true }), site, "Not checked: the last railway_up failed.", true, fork);
  const slice = remote.readTarget(site.stateDir, site.instance)?.slice ?? remote.sliceOfArgs(remote.record(site)?.upArgs);
  // ONE exec: the check, then what runs and what is mounted, read after it.
  const ran = byDaemon ?? (await remote.checkIn(site, box));
  if (!ran.results) return sandboxResult(await remote.snapshot({ tool: "railway_check", site, ...(fork ? { fork } : {}) }), site, "Not checked: nothing is running in the sandbox.", true, fork);
  const results = ran.results;
  // What runs and what is mounted came with the daemon's reply, read there after the verdict: the picture is drawn
  // from it and nothing more is asked in the sandbox. Without it (a daemon from before, a look that was cut), one exec.
  const looked = byDaemon?.look ? remote.noteLook(site, box, byDaemon.look) : undefined;
  const canvas = await remote.snapshot({ tool: "railway_check", site, ...(fork ? { fork } : {}), checks: results, ...(looked?.rows && looked.mounted ? { kept: true } : {}) });
  // Which of the two answered, for whoever measures a check (docs/speed/mcp.md).
  const lookedBy = looked?.rows && looked.mounted ? "daemon" : "exec";
  remote.writeCheck(site, fork, results.every(entry => entry.ok) && canvas.data ? { at: new Date().toISOString(), sandbox: box.id, wiring: remote.wiringOf(sandboxPlanOf(site, slice)), data: JSON.stringify([canvas.data.map(entry => [entry.service, entry.on]), canvas.guard ?? null]), results } : undefined);
  const lines = results.map(entry => `  ${entry.ok ? "ok  " : "FAIL"} ${entry.group.toLowerCase().padEnd(9)} ${entry.subject} ${entry.what} -> ${entry.target}  (${entry.detail})`);
  const shown = onScreen("railway_check", canvas.mode);
  const address = canvas.sandbox?.previews[0]?.url;
  // Asked from inside a sandbox (relayed): the request the agent makes next is from its own shell, where only the in-VM address connects.
  const caller = calls.getStore()?.caller;
  const fromInside = caller ? verifyInside(addressesInside(site), caller === box.id ? undefined : { name: `${box.name ?? box.id.slice(0, 8)}${fork ? ` (fork ${fork})` : ""}`, naming: fork ? `fork="${fork}"` : `sandbox="${box.name ?? box.id.slice(0, 8)}"` }) : "";
  const exercise = canvas.checks?.failed === 0 && address ? (caller ? `This proves the wiring, not your change. If you changed a route, request it yourself now and read the answer before you report. ${fromInside}` : `This proves the wiring, not your change. If you changed a route, request it yourself now (for example curl ${address}/<the route>) and read the answer before you report.`) : fromInside;
  return text([waited, describeCanvas(canvas), byDaemon ? byDaemon.said : "Checked from inside the sandbox, by the rlocal running there.", sandboxData(canvas), ...lines, exercise, shown].filter(Boolean).join("\n"), { on_screen: shown, ...(canvas as unknown as Record<string, unknown>), ...(byDaemon ? { lookedBy } : {}) });
}

/**
 * The flush barrier, for a read of what runs (logs): what was saved is built and running before the lines are read,
 * or the reply says why not (the build failed; still building after the bound). Undefined when no daemon answers: a
 * sandbox brought up before the workspace path has none, and its log is still worth reading.
 */
async function passedBarrier(channel: Channel, seconds = 300): Promise<Passed | undefined> {
  return channel.request("/wait", { timeoutSec: seconds }, { timeoutMs: (seconds + 30) * 1000 }).then(
    reply => ((reply as Passed | undefined)?.where ? (reply as Passed) : undefined),
    () => undefined,
  );
}

/** ONE exec: the containers of the service found by their labels, each with its state and its last lines; the build log when there is none. */
async function logsIn(site: remote.Site, box: Parameters<typeof remote.shellIn>[1], project: string, projectDir: string, key: string, count: number): Promise<string> {
  const ran = await remote.shellIn(site, box, logsScript(project, key, count, `${projectDir}/.railway/local/build/${key}.log`), 60_000, { again: remote.SAFE_TWICE });
  if (!ran.output.includes("__logs_done")) throw new remote.Unreachable(box, maskUrlPasswords(ran.output.trim()).split("\n").slice(-2).join(" | ").slice(0, 300));
  // The sandbox's secrets never come here, so they cannot be matched by value: passwords inside URLs are masked by shape.
  return maskUrlPasswords(ran.output.slice(0, ran.output.lastIndexOf("__logs_done")).trimEnd());
}

/** A named sandbox as an exec needs it: its id, and the environment and project the platform's CLI is told to look in. */
function execBox(reached: Awaited<ReturnType<typeof reach>>): Parameters<typeof remote.shellIn>[1] {
  const project = remote.projectOf(reached.site);
  if (!project) throw new Error(`Which Railway project sandbox ${nameOf(reached.facts)} is in is not known here, and a command in it cannot be sent without that. Start the server with RLOCAL_RAILWAY_PROJECT=<project id> beside RLOCAL_RAILWAY_ENVIRONMENT, or run railway_up here once. The workspace tools (read, search, edit, run with where="workspace") do not need it.`);
  return { id: reached.facts.id, ...(reached.facts.name ? { name: reached.facts.name } : {}), environment: reached.environment, project, domains: {} } as Parameters<typeof remote.shellIn>[1];
}

/**
 * railway_logs, railway_env and railway_show on a sandbox this checkout did not start (`sandbox=`): one exec in it, or
 * its own daemon's answer. Nothing of this checkout's record is used; the project inside is the one its workspace
 * directory names.
 */
async function otherSandbox(name: string, input: Record<string, unknown>, reached: Awaited<ReturnType<typeof reach>>): Promise<ToolResult> {
  if (name === "railway_show") return namedStatus(input);
  const { facts, site, projectDir } = reached;
  const project = projectDir.slice(projectDir.lastIndexOf("/") + 1);
  const box = execBox(reached);
  const who = `sandbox ${nameOf(facts)}`;
  const asked = String(input.service ?? "").trim();
  if (!asked) throw new Error(`${name} needs service: the name of a service running in ${who}. railway_status sandbox="${facts.name ?? facts.id.slice(0, 8)}" says what runs there.`);
  if (name === "railway_env") {
    const variables = await remote.envIn({ ...site, slug: project, remoteProject: project }, box, asked);
    const width = Math.max(0, ...variables.map(variable => variable.name.length));
    const lines = variables.map(variable => `  ${variable.name.padEnd(width)}  ${variable.value.length > 78 ? `${variable.value.slice(0, 75)}...` : variable.value || '""'}  [${variable.origin}${variable.from ? ` -> ${variable.from}` : ""}]`);
    return text(`${asked} in ${who}: ${variables.length} variables (secret values masked inside the sandbox, before they were sent here)\n${lines.join("\n")}`, { service: asked, sandbox: facts.id, variables });
  }
  // The key a service runs under is its name as the plan spells it; this checkout's plan is asked first, the name itself otherwise.
  let key = asked;
  try {
    key = sandboxPlanOf(site, undefined).services.find(candidate => candidate.name === asked || candidate.key === asked)?.key ?? asked;
  } catch {
    // No plan here: the name as given.
  }
  const count = Math.max(1, Math.min(400, Math.round(typeof input.lines === "number" && Number.isFinite(input.lines) ? input.lines : 60)));
  const barrier = await passedBarrier(reached.channel);
  const body = await logsIn(site, box, project, projectDir, key, count);
  if (body.startsWith("__nocontainer")) {
    const tail = body.slice("__nocontainer".length).trim();
    return text([`${asked} has no container in ${who}.`, tail ? `End of its build log:\n${tail}` : "No build log for a service of that name either: check the name."].join("\n"), { service: asked, sandbox: facts.id, containers: [] });
  }
  const containers = [...body.matchAll(/^--- (\S+) \(([^)]*)\) ---$/gm)].map(match => ({ container: match[1]!, state: match[2]! }));
  return text(`${barrier ? logsLead(barrier) : `In ${who}:`}\n${body.length > 24_000 ? `(earlier output cut)\n${body.slice(-24_000)}` : body}`, { service: asked, sandbox: facts.id, containers, ...(barrier ? { generation: barrier.where.applied } : {}) });
}

async function sandboxLogs(input: SliceInput & { service?: string; lines?: number }, options: Options): Promise<ToolResult> {
  const site = remote.siteFor(options);
  const fork = input.fork?.trim() || undefined;
  const box = requireSandbox(site, fork);
  const plan = sandboxPlanOf(site, remote.readTarget(site.stateDir, site.instance)?.slice);
  const service = plan.services.find(candidate => candidate.name === input.service || candidate.key === input.service);
  if (!service) throw new Error(`No running service named "${String(input.service ?? "")}". Services in the slice: ${plan.services.map(candidate => candidate.name).join(", ")}.`);
  const count = Math.max(1, Math.min(400, Math.round(typeof input.lines === "number" && Number.isFinite(input.lines) ? input.lines : 60)));
  // The wait is the daemon's flush barrier (the log asked for is the new code's), and the result names the generation the lines belong to.
  const channel = channelFor(input as Record<string, unknown>);
  // A bring-up still running is not waited for: its log is what is wanted while it comes up or fails.
  const barrier = channel && remote.readJob(site, fork)?.job.state !== "running" ? await passedBarrier(channel) : undefined;
  await remote.connect();
  const waited = barrier ? logsLead(barrier) : "";
  const body = await logsIn(site, box, site.remoteProject, `/work/${site.slug}`, service.key, count);
  if (body.startsWith("__nocontainer")) {
    const found = remote.readJob(site, fork);
    const up = found ? maskUrlPasswords(readTail(found.file.log, 64 * 1024).trimEnd().split("\n").slice(-20).join("\n")) : "";
    const tail = body.slice("__nocontainer".length).trim();
    return text([`${service.name} has no container in the sandbox yet.`, tail ? `End of its build log:\n${tail}` : "", up ? `Tail of the last railway_up:\n${up}` : "Nothing has been started; call railway_up."].filter(Boolean).join("\n"), { service: service.name, containers: [] });
  }
  const containers = [...body.matchAll(/^--- (\S+) \(([^)]*)\) ---$/gm)].map(match => ({ container: match[1]!, state: match[2]! }));
  return text(`${waited ? `${waited}\n` : ""}${body.length > 24_000 ? `(earlier output cut)\n${body.slice(-24_000)}` : body}`, { service: service.name, containers, ...(barrier ? { generation: barrier.where.applied, ...(barrier.buildFailed ? { buildFailed: barrier.buildFailed.generation } : {}), ...(barrier.timedOut ? { building: barrier.where.generation } : {}) } : {}) });
}

async function sandboxEnv(input: SliceInput & { service?: string }, options: Options): Promise<ToolResult> {
  const site = remote.siteFor(options);
  const fork = input.fork?.trim() || undefined;
  const box = requireSandbox(site, fork);
  if (remote.readJob(site, fork)?.job.state === "running") throw new Error("A railway_up is still starting this sandbox. Wait for railway_status to report READY or FAILED, then ask again.");
  const variables = await remote.envIn(site, box, String(input.service ?? ""));
  const order = ["config", "override", "missing", "generated", "database", "bucket", "railway"];
  variables.sort((a, b) => order.indexOf(a.origin) - order.indexOf(b.origin) || a.name.localeCompare(b.name));
  const width = Math.max(...variables.map(variable => variable.name.length));
  const lines = variables.map(variable => `  ${variable.name.padEnd(width)}  ${variable.value.length > 78 ? `${variable.value.slice(0, 75)}...` : variable.value || '""'}  [${variable.origin}${variable.from ? ` -> ${variable.from}` : ""}]`);
  return text(`${input.service} in the sandbox: ${variables.length} variables (secret values masked inside the sandbox, before they were sent here)\n${lines.join("\n")}`, { service: input.service, variables });
}

/**
 * railway_down fork=<x> where x is the base sandbox itself ("base", its id, or whatever else resolves to it): the
 * refusal, in words that say nothing was deleted and what does delete what. "" when x is a fork. Pure.
 */
export function baseIsNotAFork(fork: string, isBase: boolean, forks: string[]): string {
  if (!isBase) return "";
  const with_ = forks.length ? ` (that deletes its ${forks.length === 1 ? "fork" : `${forks.length} forks`} too: ${forks.join(", ")})` : "";
  return `Nothing was deleted or stopped. fork="${fork}" names the base sandbox, and the base is not a fork: railway_down fork=<label> deletes one fork${forks.length ? ` (${forks.join(", ")})` : ""} and leaves the base. To delete the base sandbox itself, call railway_down destroy=true with no fork${with_}. To stop the containers and keep the sandbox, call railway_down with no fork and no destroy.`;
}

async function sandboxDown(input: SliceInput & { volumes?: boolean; destroy?: boolean; keep?: string }, options: Options): Promise<ToolResult> {
  const site = remote.siteFor(options);
  const fork = input.fork?.trim() || undefined;
  const saved = remote.record(site);
  if (!saved?.id) {
    return text(`${where(site)}: there is no sandbox to stop.`, { project: site.evaluated.project.name, target: "sandbox", stopped: true });
  }
  const keep = typeof input.keep === "string" && input.keep.trim() ? input.keep.trim() : undefined;
  if (keep) {
    if (fork || input.destroy === true) throw new Error("keep deletes every fork but the one it names; it cannot be combined with fork or destroy.");
    const kept = remote.boxOf(site, keep)!;
    if (kept.id === saved.id) throw new Error("keep names the fork to keep; the base sandbox is always kept. To delete every fork, delete them by label; to delete everything, destroy=true.");
    if (remote.forksInFlight(site).length) throw new Error("Forks of this sandbox are still being made. Wait for railway_status to list them, then keep one.");
    const others = (saved.forks ?? []).filter(candidate => candidate.id !== kept.id);
    for (const other of others) remote.cancelUp(site, other.label);
    remote.forgetContainers();
    // The platform acknowledges each delete at once and can take minutes to act on one; nobody waits for that here.
    const ran = await remote.runCli(site, ["sandbox", "destroy", "--target", remote.sandboxBackend(), "--keep", keep], 100_000);
    if (ran.status !== 0) throw new Error(`Could not delete the other forks: ${maskUrlPasswords(ran.output.trim()).slice(-600)}`);
    // Stopped waiting: a failure the client printed without exiting is the outcome, never "deleted".
    const keptSaid = ran.timedOut ? remote.readTimedOut(maskUrlPasswords(ran.output)) : undefined;
    if (keptSaid?.state === "failed") throw new Error(`Could not delete the other forks: ${keptSaid.line} (the client said so and did not exit; this tool stopped waiting after 100 s). railway_status lists which forks are still there.`);
    const result = remote.readSweep(site)?.rows.find(row => row.sandbox === kept.id)?.result;
    // The address of a service that runs there: the slice's own, not every domain the sandbox publishes.
    const running = sandboxPlanOf(site, remote.readTarget(site.stateDir, site.instance)?.slice ?? remote.sliceOfArgs(saved.upArgs)).services.map(service => service.name);
    const address = running.filter(name => kept.domains[name]).map(name => `https://${kept.domains[name]!.split("@")[0]}`)[0];
    // Design 6.6: the winner has the winning code and data, so home moves to it. On forks made the old way only what is true is said.
    remote.writeTarget(site.stateDir, site.instance, { ...(remote.readTarget(site.stateDir, site.instance) ?? { target: "sandbox" }), home: keep });
    const fromInside = calls.getStore()?.caller !== undefined;
    const baseAddress = running.filter(name => saved.domains[name]).map(name => `https://${saved.domains[name]!.split("@")[0]}`)[0];
    const words = describeKeep({ fork: keep, ...(address ? { preview: address } : {}), ...(result ? { ran: result.candidate } : {}) }, { name: saved.name ?? saved.id.slice(0, 8), ...(baseAddress ? { preview: baseAddress } : {}), idleMinutes: Number(process.env.RAILWAY_MCP_SANDBOX_IDLE_MINUTES) || 120 }, exportsSaid(ran.output, others), fromInside);
    // To a caller inside the base, "home" is where it runs: the kept fork is given as where the work continues, and home as the base.
    return text(`${words}\nThe platform removes each deleted fork within seconds to a few minutes. The Railway environment the data was forked from was never written to.`, { project: site.evaluated.project.name, target: "sandbox", kept: keep, ...(fromInside ? { continuesIn: keep, home: "base" } : { home: keep }), deleted: others.map(other => other.label), ...(address ? { preview: address } : {}), ...(result ? { ran: result.candidate, verdict: result.verdict } : {}) });
  }
  // fork= deletes ONE fork. The base is not a fork: the client, given the base as the box to destroy, destroys the base
  // and every fork with it (found live: fork="base" did that under words that said the base was untouched). Refused before anything is touched.
  const notAFork = fork ? baseIsNotAFork(fork, remote.boxOf(site, fork)?.id === saved.id, (saved.forks ?? []).map(candidate => candidate.label)) : "";
  if (notAFork) return { ...text(`${where(site)}: ${notAFork}`, { project: site.evaluated.project.name, target: "sandbox", fork, destroyed: false, state: "refused" }), isError: true };
  const cancelled = remote.cancelUp(site, fork);
  remote.forgetContainers();
  if (fork) {
    const ran = await remote.runCli(site, ["sandbox", "destroy", "--target", remote.sandboxBackend(), "--box", fork], 100_000);
    if (ran.status !== 0) throw new Error(`Could not delete fork ${fork}: ${maskUrlPasswords(ran.output.trim()).slice(-400)}`);
    if (ran.timedOut) {
      const gone = destroyOutcome({ what: `Fork ${fork}`, output: maskUrlPasswords(ran.output), stillListed: await stillListed(site, (saved.forks ?? []).filter(candidate => candidate.label === fork).map(candidate => candidate.id)), limitSeconds: 100 });
      if (gone.state !== "deleted") return { ...text(`${where(site)}: ${gone.words}`, { project: site.evaluated.project.name, target: "sandbox", fork, destroyed: false, state: gone.state }), isError: true };
    }
    const left = describeLeft(exportsSaid(ran.output, (saved.forks ?? []).filter(candidate => candidate.label === fork)));
    return text(`${where(site)}: fork ${fork} deleted, with its own forks of the data. The base sandbox and the other forks are untouched.${left ? ` ${left}` : ""}`, { project: site.evaluated.project.name, target: "sandbox", fork, destroyed: true });
  }
  if (input.destroy === true) {
    const forks = saved.forks?.length ?? 0;
    const ran = await remote.runCli(site, ["sandbox", "destroy", "--target", remote.sandboxBackend()], 100_000);
    if (ran.status !== 0) throw new Error(`Could not delete the sandbox: ${maskUrlPasswords(ran.output.trim()).slice(-400)}`);
    // Stopped waiting: only what is known is said, and this directory's record is kept unless the platform no longer lists the sandbox.
    const outcome = ran.timedOut ? destroyOutcome({ what: `Sandbox ${saved.id}`, output: maskUrlPasswords(ran.output), stillListed: await stillListed(site, [saved.id]), limitSeconds: 100 }) : undefined;
    if (outcome && outcome.state !== "deleted") return { ...text(`${where(site)}: ${outcome.words}`, { project: site.evaluated.project.name, target: "sandbox", destroyed: false, state: outcome.state }), isError: true };
    // S1: the end of a session says where the work is, as keep and ship do.
    const left = describeLeft(exportsSaid(ran.output, [{ id: saved.id, label: "base", ...(saved.name ? { name: saved.name } : {}) }, ...(saved.forks ?? [])]));
    remote.writeTarget(site.stateDir, site.instance, { target: "local" });
    remote.forgetJobs(site);
    for (const gone of [saved.id, ...(saved.forks ?? []).map(candidate => candidate.id)]) detachRelay(gone);
    return text(`${where(site)}: sandbox ${saved.id} deleted${outcome ? " (the platform no longer lists it; the client was still finishing when this tool stopped waiting)" : ""}${forks ? ` with its ${forks} fork(s)` : ""}${cancelled ? ", start in flight cancelled" : ""}. Its preview URLs no longer answer. The volume forks it held are deleted with it; the environment's own volumes were never touched.${left ? `\n${left}` : ""}`, { project: site.evaluated.project.name, target: "sandbox", destroyed: true, forksDestroyed: forks, cancelledJob: cancelled });
  }
  const volumes = input.volumes === true;
  const ran = await remote.rlocalIn(site, saved, ["down", ...(volumes ? ["--volumes"] : [])], 120_000);
  if (ran.status !== 0) throw new Error(`rlocal down in the sandbox failed: ${maskUrlPasswords(ran.output.trim()).slice(-600)}`);
  remote.forgetContainers();
  return text(
    `${where(site)}: stopped in sandbox ${saved.id}${cancelled ? ", start in flight cancelled" : ""}. ${volumes ? "The data volumes inside were deleted." : "Data kept; railway_up finds it again."} The sandbox itself is kept (it removes itself when idle; this server asks for ${idleAsked()} idle minutes when it creates one); railway_down destroy=true deletes it.`,
    { project: site.evaluated.project.name, target: "sandbox", sandbox: saved.id, stopped: true, volumesDeleted: volumes, cancelledJob: cancelled, destroyed: false },
  );
}

/** The start of a job's log (where the client says how the sandbox began); empty when it cannot be read. */
function headOf(file: string, bytes = 32 * 1024): string {
  try {
    return readFileSync(file, "utf8").slice(0, bytes);
  } catch {
    return "";
  }
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
const tailOf = outputTail;

/** What one command in one service of one sandbox came to: the container asked for by name, the mounts read in the same breath. */
interface Ran {
  /** Undefined when the command did not report an exit code: it timed out, or the sandbox could not be asked. */
  exitCode: number | undefined;
  output: string;
  ms: number;
  /** What the stateful services there are really on, read with the command. */
  data: ReturnType<typeof remote.truthOf>;
  container: string;
  /** Set when there is no exit code: why. */
  problem?: string;
  /** The measurement run after the command, in the same exec. */
  measure?: { exitCode?: number; output: string };
  /** The measurement run before the command, in the same exec. */
  before?: { exitCode?: number; output: string };
}

/**
 * Runs a command in a service's container in a sandbox. The same exec first reports what the containers there mount,
 * so the answer always comes with what data it was measured on. `guard` refuses to run when a service that should be
 * on forked data is not: a candidate measured on an empty table would "pass".
 */
async function runInSandbox(site: remote.Site, box: Parameters<typeof remote.containersIn>[1], plan: ReturnType<typeof sandboxPlanOf>, serviceName: string, command: string, seconds: number, options: { fork?: string; guard?: boolean; measure?: { service: string; command: string }; before?: boolean; look?: boolean } = {}): Promise<Ran> {
  const service = plan.services.find(candidate => candidate.name === serviceName || candidate.key === serviceName);
  if (!service) throw new Error(`No running service named "${serviceName}". Services in the slice: ${plan.services.map(candidate => candidate.name).join(", ")}.`);
  const measureService = options.measure ? plan.services.find(candidate => candidate.name === options.measure!.service || candidate.key === options.measure!.service) : undefined;
  const saved = remote.record(site);
  // The forks the sandbox was created with: the guard, decided in the sandbox in the same exec, refuses to run beside one.
  const wanted = options.guard ? Object.entries(saved?.volumes ?? {}).flatMap(([name, volume]) => (key => (key ? [{ service: key, mountPath: volume.mountPath }] : []))(plan.services.find(candidate => candidate.name === name)?.key)) : [];
  const started = Date.now();
  // ONE exec: what is mounted, the container found by its labels, the guard, the command, and the measurement after it.
  const ran = await remote.shellIn(site, box, runScript({ project: site.remoteProject, service: service.key, command, ...(wanted.length ? { guard: wanted } : {}), ...(options.measure && measureService ? { measure: { service: measureService.key, command: options.measure.command }, ...(options.before ? { before: true } : {}) } : {}), ...(options.look ? { look: true } : {}) }), (seconds + (options.measure ? 120 * (options.before ? 2 : 1) : 0)) * 1000);
  const ms = Date.now() - started;
  const { mounted } = remote.noteLook(site, box, ran.output);
  const data = remote.truthOf(site, plan, saved, mounted, options.fork);
  const answer = parseRun(ran.output);
  const container = answer.container ?? "";
  if (mounted && !answer.running) throw new Error(`${service.name} has no running container in the sandbox${options.fork ? ` (fork ${options.fork})` : ""}: the sandbox answered, and it is not running there. railway_status${options.fork ? ` fork="${options.fork}"` : ""} says what state it is in.`);
  if (options.guard) {
    const wrong = data.filter(entry => entry.on === "unmounted" || (entry.on === "new" && entry.mountPath) || entry.on === "unverified");
    if (wrong.length || answer.guardFailed?.length) return { exitCode: undefined, output: "", ms: 0, data, container, problem: `not run: ${(wrong.length ? wrong.map(entry => `${entry.service} ${entry.on === "unverified" ? "could not be verified to be" : "is not"} on the forked data`) : answer.guardFailed!.map(name => `${name} is not on the forked data`)).join(", ")} in this fork` };
  }
  const pre = answer.before ? { ...(answer.before.exitCode === undefined ? {} : { exitCode: answer.before.exitCode }), output: maskUrlPasswords(answer.before.output) } : undefined;
  if (pre && pre.exitCode !== 0 && answer.exitCode === undefined) return { exitCode: undefined, output: "", ms: Date.now() - started, data, container, before: pre, problem: `not run: the measurement did not run in this fork (${pre.exitCode === undefined ? "no exit code" : `exit ${pre.exitCode}`})` };
  const output = maskUrlPasswords(answer.output);
  const measured = answer.measure ? { ...(answer.measure.exitCode === undefined ? {} : { exitCode: answer.measure.exitCode }), output: maskUrlPasswords(answer.measure.output) } : undefined;
  if (answer.exitCode !== undefined) return { exitCode: answer.exitCode, output, ms, data, container, ...(measured ? { measure: measured } : {}), ...(pre ? { before: pre } : {}) };
  // No exit code came back. Either the command outlived its time, or the request to the sandbox failed: those are not the command failing.
  const said = maskUrlPasswords(ran.output).trim().split("\n").filter(line => line && !/^__/.test(line)).slice(-2).join(" | ").slice(0, 300);
  const problem = ran.status === 124 ? `the command did not finish in ${seconds} s (it may still be running there)` : `the sandbox could not be asked (${said || `exit ${ran.status}`}): whether the command ran is not known`;
  return { exitCode: undefined, output: mounted ? output : "", ms, data, container, problem };
}

/**
 * Waits for what a result on running code would be premature without: a bring-up still going.
 * Returns what it waited for, in words for the result, or "" when nothing was in flight. Never longer than `seconds`.
 */
async function liveCode(site: remote.Site, fork: string | undefined, seconds: number): Promise<string> {
  const before = remote.pendingOf(site, fork, { forks: false });
  if (before.length === 0) return "";
  const settled = await remote.settle(site, fork, Date.now() + seconds * 1000, { forks: false, failFast: false, quiet: {} });
  if (settled.quiet) throw new Error(`Nothing was run or checked: a start is still running in the sandbox and has gone quiet, so there is no finished version to answer from.\n${quietWords(settled.quiet, [], undefined)}`);
  if (settled.pending.length) throw new Error(`${settled.pending.map(entry => entry.what).join(" and ")} did not finish in ${seconds} s, so nothing was run: the answer would have come from the version before it. Call railway_status (it waits and says how it ended), then ask again.`);
  return `Waited ${(settled.waitedMs / 1000).toFixed(1)} s for ${before.map(entry => entry.what).join(" and ")}; what follows is from after it.`;
}

/** One command inside a service's container, wherever the slice runs. */
async function toolRun(input: SliceInput & { service?: string; command?: string; timeout_seconds?: number }): Promise<ToolResult> {
  const options = toOptions({ cwd: input.cwd, instance: input.instance }, DEFAULTS);
  const command = typeof input.command === "string" ? input.command.trim() : "";
  if (!command) throw new Error("command is required: the shell command to run inside the service's container.");
  const seconds = Math.max(1, Math.min(600, Math.round(typeof input.timeout_seconds === "number" && Number.isFinite(input.timeout_seconds) ? input.timeout_seconds : 120)));
  if (targetOf(input, options) === "sandbox") {
    const site = remote.siteFor(options);
    const fork = input.fork?.trim() || undefined;
    const box = requireSandbox(site, fork);
    const plan = sandboxPlanOf(site, remote.readTarget(site.stateDir, site.instance)?.slice ?? remote.sliceOfArgs(remote.record(site)?.upArgs));
    // A command sent while the slice is still coming up waits for it: it does not answer from what ran before.
    const [waited] = await Promise.all([liveCode(site, fork, Math.max(seconds, 120)), remote.connect()]);
    const ran = await runInSandbox(site, box, plan, String(input.service ?? ""), command, seconds, { ...(fork ? { fork } : {}) });
    const head = `${input.service} in sandbox ${box.id}${fork ? ` (fork ${fork})` : ""}: ${ran.exitCode === undefined ? `NO RESULT: ${ran.problem}` : `exit ${ran.exitCode}`}. ${dataTruthShort(ran.data)}.`;
    return { ...text(`${waited ? `${waited}\n` : ""}${head}\n${tailOf(ran.output) || "(no output)"}`, { service: input.service, container: ran.container, ...(ran.exitCode === undefined ? {} : { exitCode: ran.exitCode }), target: "sandbox", data: ran.data, ...(fork ? { fork } : {}) }), ...(ran.exitCode === undefined ? { isError: true } : {}) };
  }
  refuseSandboxOnly(input);
  requireDocker();
  const loaded = await loadFor(options);
  const service = findService(loaded, input.service);
  const row = loaded.compose.ps().find(candidate => candidate.service === service.key && candidate.state === "running");
  if (!row) throw new Error(`${service.name} has no running container. railway_status says what state it is in.`);
  const ran = await new Promise<{ status: number; output: string }>(done => {
    const child = spawn("docker", ["exec", row.name, "sh", "-c", command], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done({ status: 124, output: `${output}\n(stopped after ${seconds} s)` });
    }, seconds * 1000);
    child.stdout.on("data", chunk => (output += chunk));
    child.stderr.on("data", chunk => (output += chunk));
    child.on("error", error => { clearTimeout(timer); done({ status: 127, output: error.message }); });
    child.on("close", code => { clearTimeout(timer); done({ status: code ?? 1, output }); });
  });
  const body = scrub(tailOf(ran.output), secretsOf(loaded), mask);
  return text(`${service.name} on this machine (${row.name}): exit ${ran.status}. Data here is this machine's own volumes, not a Railway environment's.\n${body || "(no output)"}`, { service: service.name, container: row.name, exitCode: ran.status, target: "local" });
}

/** What there is to start from instead of from nothing, in the words of a result. Empty when there is none. */
function savedTemplates(list: remote.TemplateView[]): string {
  return remote.describeSaves(list);
}

/**
 * What a save came to, from what is known: the client's exit, what it printed, and whether a save by that name is
 * listed now. `saved` only when the client ended well. The words END with what to tell the person. Pure.
 */
export function saveOutcome(given: { name: string; status: number; timedOut: boolean; output: string; listed: boolean | undefined; limitSeconds: number }): { saved: boolean; state: "saved" | "failed" | "in-progress" | "unknown"; words: string } {
  const { name } = given;
  const listed = given.listed === undefined ? `Whether a save named "${name}" is listed now could not be read (the listing did not answer in time).` : given.listed ? `A save named "${name}" IS listed now.` : `No save named "${name}" is listed now.`;
  const lost = "The work is only in the running sandbox until a save succeeds: do not let the sandbox be deleted on the strength of this.";
  if (!given.timedOut && given.status === 0) {
    return {
      saved: true,
      state: "saved",
      words: given.listed === false ? `${listed} The client reported the save as taken, so the listing may be behind: railway_plan lists it once it is there. Tell the person: saved as "${name}", not yet seen in the list.` : `${listed} Tell the person: saved${given.listed ? " and listed" : ""} as "${name}".`,
    };
  }
  if (!given.timedOut) {
    const said = remote.readTimedOut(given.output);
    return { saved: false, state: "failed", words: `NOT SAVED: ${said.state === "failed" ? said.line : given.output.trim().slice(-500) || `the client ended with exit ${given.status}`} ${listed} ${lost} Tell the person: not saved, and why.` };
  }
  const said = remote.readTimedOut(given.output, remote.SAVE_ASKED);
  const stopped = `this tool stopped waiting after ${given.limitSeconds} s and the client had not ended`;
  if (said.state === "failed") return { saved: false, state: "failed", words: `NOT SAVED: ${said.line} (The client said so and did not exit; ${stopped}.) ${listed}${given.listed ? ` If it is listed it is a copy the client did not vouch for: do not start from it.` : ""} ${lost} Tell the person: not saved, and why.` };
  if (said.state === "in-progress" && remote.platformAnswered(given.output)) return { saved: false, state: "in-progress", words: `NOT SAVED YET, in progress: the platform has taken the disk, and the client was still CHECKING it when ${stopped}. Until that check passes the copy is held under an unchecked name, is not listed, and is deleted if anything changed in the sandbox while it was taken; it gets the name "${name}" only when the check passes. ${listed} It is saved only when railway_plan lists "${name}"; until then ${lost.charAt(0).toLowerCase()}${lost.slice(1)} Tell the person: not saved yet, the copy is being checked; do not give them the name as a way back until it is listed.` };
  if (said.state === "in-progress") return { saved: false, state: "in-progress", words: `NOT SAVED YET, in progress: the platform was asked to take the disk ("${said.line}") and the client had not reported the end when ${stopped}. ${listed} It is saved only when railway_plan lists "${name}" AND a later railway_save or railway_plan says so; until then ${lost.charAt(0).toLowerCase()}${lost.slice(1)} Tell the person: not saved yet, still in progress; do not give them the name as a way back until it is listed.` };
  return { saved: false, state: "unknown", words: `NOT SAVED, and why is not known: ${stopped}, without saying that the platform had been asked for the disk or that anything failed. Its last line was: ${said.line ? `"${said.line}"` : "(it printed nothing)"}. ${listed}${given.listed ? " A listed copy the client did not finish vouching for is not one to start from." : ""} ${lost} Tell the person: not saved; the reason is not known; railway_save again.` };
}

/** A destroy this tool stopped waiting for: said as what is known (a failure line; else whether the platform still lists it). Pure. */
export function destroyOutcome(given: { what: string; output: string; stillListed: boolean | undefined; limitSeconds: number }): { state: "deleted" | "failed" | "in-flight" | "unknown"; words: string } {
  const said = remote.readTimedOut(given.output);
  const stopped = `this tool stopped waiting after ${given.limitSeconds} s and the client had not ended`;
  if (said.state === "failed") return { state: "failed", words: `NOT DELETED: ${said.line} (The client said so and did not exit; ${stopped}.)` };
  if (given.stillListed === false) return { state: "deleted", words: `${given.what} is deleted: the platform no longer lists it (${stopped}; it was finishing its own bookkeeping).` };
  if (given.stillListed === true) return { state: "in-flight", words: `${given.what} is NOT KNOWN TO BE DELETED: ${stopped}, and the platform still lists it. Its last line was: ${said.line ? `"${said.line}"` : "(it printed nothing)"}. The platform can take minutes to act on a delete: railway_status lists what is still there; say it is deleted only when it is not listed.` };
  return { state: "unknown", words: `${given.what} is NOT KNOWN TO BE DELETED: ${stopped}, and the platform's list could not be read to see. Its last line was: ${said.line ? `"${said.line}"` : "(it printed nothing)"}. railway_status lists what is still there.` };
}

/**
 * What a first start will do, said with the start: which saves it passes by (this checkout's own named as the way
 * back), and how it begins. `began` is the start's own decision (remote.startChoice: the rule `sandbox up` applies,
 * over the platform's list): from an automatic template it says so (the images built there, this checkout's code,
 * the data a fresh fork of the environment's volumes), and "builds from nothing" is said only when that is the
 * decision. Which images are reused is the apply's to find (src/build.ts compares each build context), so the note
 * promises none. With no decision known (the list was not read in time) neither is claimed. An automatic template is
 * never listed among the saves passed by. Pure.
 */
export function passedBySaves(list: remote.TemplateView[], began?: { path: string; template?: string; data?: string; nearest?: true }): string {
  const newest = (a: remote.TemplateView, b: remote.TemplateView) => b.savedAt.localeCompare(a.savedAt);
  // A capture the platform took at a teardown is nobody's named save: counted, the three latest named (seen: fifty names in one note).
  const captures = list.filter(entry => remote.isTeardownCapture(entry.name)).sort(newest);
  const own = list.filter(entry => entry.whose === "this" && !remote.isTeardownCapture(entry.name)).sort(newest);
  const others = list.filter(entry => entry.whose !== "this" && !entry.record?.automatic && !entry.name.startsWith("auto-") && !remote.isTeardownCapture(entry.name)).sort(newest);
  const names = (rows: remote.TemplateView[]) => rows.map(entry => `"${entry.name}"`).join(", ");
  const passed = [own.length ? `this checkout's own save${own.length === 1 ? "" : "s"} ${names(own)}` : "", others.length ? `the save${others.length === 1 ? "" : "s"} of another checkout or machine ${names(others)}` : "", captures.length ? `the ${captures.length} disk${captures.length === 1 ? "" : "s"} the platform captured when sandboxes were removed (${captures.length > 3 ? "the latest three: " : ""}${names(captures.slice(0, 3))})` : ""].filter(Boolean).join(", nor ");
  const back = own.length ? ` If the person is coming back to their saved work, that is template="${own[0]!.name}" (this checkout's newest own save).` : others.length ? " This checkout has saved nothing itself: none of those is known to be the person's earlier work." : "";
  if (began?.path === "automatic-template" && began.template) {
    const data = began.data === "environment" ? "the data is a fresh fork of the environment's volumes as they are now, nothing of the template's" : began.data === "template" ? "the data is the template's copy" : "no volume is forked";
    const images = `${began.nearest ? "the latest saved disk of this slice, built from other dependency files or recipes" : "a disk saved by an earlier bring-up with the same dependency files and recipes"}: the image of each service is reused where its build context is what that image was built from, and rebuilt there where it differs`;
    return ` Note: this start uses the automatic template "${began.template}" (${images}). The code is this checkout's, put in fresh; ${data}. Nobody's work is in that template.${passed ? ` It does not use ${passed}.${back}` : ""}`;
  }
  if (!passed) return "";
  if (began?.path === "cold") return ` Note: this start builds from nothing, on the environment's data as it is now; it does not use ${passed}.${back}`;
  return ` Note: this start is on the environment's data as it is now; it does not use ${passed}. Whether it builds from nothing or starts from an automatic template of images built earlier was not read in time: railway_status says how it began.${back}`;
}

/** A start from a save this checkout did not make: said in the start's result, with this checkout's own newest if it has one. Pure. */
export function borrowedSave(template: string | undefined, list: remote.TemplateView[]): string {
  if (!template) return "";
  const asked = list.find(entry => entry.name === template);
  if (!asked || asked.whose === "this") return "";
  const own = list.filter(entry => entry.whose === "this");
  return ` Note: "${template}" was NOT saved by this checkout (it is another checkout's or machine's${asked.fromName ? `, from sandbox ${asked.fromName}` : ""}): the sandbox will hold that save's code and data, not this checkout's earlier work. ${own.length ? `This checkout's own newest save is "${own[0]!.name}".` : "This checkout has no save of its own."} Tell the person which one was started.`;
}

/** Is any of these sandboxes still on the platform's list? One listing, bounded; undefined when it could not be read. */
async function stillListed(site: remote.Site, ids: string[]): Promise<boolean | undefined> {
  const environment = remote.environmentOf(site);
  if (!environment) return undefined;
  return within(liveIn(environment, 0).then(live => live.some(each => ids.includes(each.id)) as boolean | undefined, () => undefined), 8000, undefined);
}

async function toolSave(input: SliceInput & { name?: string }): Promise<ToolResult> {
  const options = toOptions({ cwd: input.cwd, instance: input.instance }, DEFAULTS);
  if (targetOf({}, options, { only: true }) !== "sandbox") throw new Error('Only a sandbox can be saved as a template, and this project is not running in one. Start it there with railway_up target="sandbox", wait for READY, then save.');
  const site = remote.siteFor(options);
  const saved = remote.record(site);
  if (!saved?.id) throw new Error('There is no sandbox to save yet. Start one with railway_up target="sandbox".');
  if (remote.sandboxBackend() !== "raildev") throw new Error("Saving a sandbox as a template is only available on Railway's development environment for now.");
  const fork = input.fork?.trim() || undefined;
  const box = requireSandbox(site, fork);
  const name = templateName(typeof input.name === "string" ? input.name : "");
  if (remote.readJob(site, fork)?.job.state === "running") throw new Error("A railway_up is still starting the sandbox. Wait for railway_status to report READY, then save: a template holds the disk as it is at that moment.");
  if (remote.forksInFlight(site).length) throw new Error("Forks of this sandbox are still being made. Wait for railway_status to list them READY, then save.");
  await remote.connect();
  const SAVE_LIMIT_MS = 280_000;
  const ran = await remote.runCli(site, ["sandbox", "save", name, "--target", remote.sandboxBackend(), ...(fork ? ["--box", fork] : [])], SAVE_LIMIT_MS);
  remote.forgetTemplates();
  // Where this checkout itself was when it saved: with the client's record of the sandbox, it is how the save is told from another checkout's later.
  const branchNow = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: site.root, encoding: "utf8", timeout: 5000 }).stdout?.trim();
  const commitNow = spawnSync("git", ["rev-parse", "HEAD"], { cwd: site.root, encoding: "utf8", timeout: 5000 }).stdout?.trim();
  if (ran.status === 0 && !ran.timedOut) remote.noteSave(site.stateDir, name, { savedAt: new Date().toISOString(), ...(branchNow && branchNow !== "HEAD" ? { branch: branchNow } : {}), ...(commitNow && /^[0-9a-f]{40}$/.test(commitNow) ? { commit: commitNow } : {}) });
  // After any save, whichever way it ended: is a save by that name listed NOW? One listing, bounded; undefined when it could not be read.
  const listedNow = await within(remote.templates(site, 8000).then(list => list.some(entry => entry.name === name) as boolean | undefined, () => undefined), 9000, undefined);
  const outcome = saveOutcome({ name, status: ran.status, timedOut: ran.timedOut, output: maskUrlPasswords(ran.output), listed: listedNow, limitSeconds: SAVE_LIMIT_MS / 1000 });
  if (!outcome.saved) return { ...text(`${where(site, fork)}: sandbox ${box.id}: ${outcome.words}`, { project: site.evaluated.project.name, target: "sandbox", sandbox: box.id, template: name, saved: false, state: outcome.state, ...(listedNow === undefined ? {} : { listed: listedNow }), ...(fork ? { fork } : {}) }), ...(outcome.state === "in-progress" ? {} : { isError: true }) };
  const data = Object.keys(saved.volumes ?? {});
  const took = /saved from sandbox \S+ in ([^:]+):/.exec(ran.output)?.[1];
  const body = [
    `${where(site, fork)}: sandbox ${box.id} saved as template "${name}"${took ? ` in ${took}` : ""}.`,
    `It holds the disk as it is now (the code, the images built there) and ${data.length ? `its own copy-on-write fork of the data (${data.join(", ")}), with everything written to it so far` : "no data volumes (this sandbox has none)"}.`,
    "The sandbox keeps running and was not changed; what it writes from now on is not in the template.",
    `To come back to this state: railway_up target="sandbox" template="${name}" starts a new sandbox from it, with nothing to build and its own fork of that data. It can be started from any number of times, by anyone working on this environment, also after this sandbox is gone. It stays until deleted (railway_down template="${name}").`,
    `It is on this checkout's record as its own (saved from THIS checkout's sandbox ${box.name ?? box.id.slice(0, 8)}): railway_status and railway_plan list it first, apart from the saves of other checkouts in this environment.`,
    outcome.words,
  ].join("\n");
  return text(body, { project: site.evaluated.project.name, target: "sandbox", sandbox: box.id, template: name, saved: true, state: outcome.state, ...(listedNow === undefined ? {} : { listed: listedNow }), ...(data.length ? { data } : {}), ...(fork ? { fork } : {}) });
}

async function deleteTemplate(input: SliceInput, options: Options): Promise<ToolResult> {
  if (remote.sandboxBackend() !== "raildev") throw new Error("Templates are only available on Railway's development environment for now.");
  const name = templateName(String(input.template));
  const site = remote.siteFor(options);
  const listed = await remote.templates(site, 25_000);
  if (!listed.some(entry => entry.name === name)) return text(`${where(site)}: there is no saved template named "${name}".${listed.length ? ` Saved: ${listed.map(entry => `${entry.name} (${entry.whose === "this" ? "this checkout's" : "another checkout's or machine's"})`).join(", ")}.` : ""} Nothing was deleted or stopped.`, { project: site.evaluated.project.name, template: name, deleted: false });
  const environment = process.env.RLOCAL_RAILWAY_ENVIRONMENT;
  const ran = await remote.runCli(site, ["sandbox", "templates", "--delete", name, "--target", remote.sandboxBackend(), ...(environment ? ["--railway-environment", environment] : [])], 120_000);
  remote.forgetTemplates();
  if (ran.status !== 0) throw new Error(`Could not delete template "${name}": ${maskUrlPasswords(ran.output.trim()).slice(-400)}`);
  const deleteSaid = ran.timedOut ? remote.readTimedOut(maskUrlPasswords(ran.output)) : undefined;
  if (deleteSaid?.state === "failed") throw new Error(`Could not delete template "${name}": ${deleteSaid.line} (the client said so and did not exit; this tool stopped waiting after 120 s). railway_plan lists whether it is still there.`);
  const from = remote.record(site)?.template === name ? " The sandbox that was started from it keeps running on its own forks." : "";
  return text(`${where(site)}: template "${name}" ${ran.timedOut ? "is being deleted" : "deleted"}, with the data forks it held. No new sandbox can be started from it.${from} Nothing else was stopped or deleted.`, { project: site.evaluated.project.name, template: name, deleted: true });
}

/** What the room check last answered for an environment: how many sandboxes were live and what the plan allows. */
interface RoomSeen {
  at: number;
  live: number;
  limit?: number;
}
const roomSeen = new Map<string, RoomSeen>();
/** A count this old no longer lets a fork start before the count is read again. */
export const ROOM_FRESH_MS = 5 * 60_000;
/** How far under the plan's limit the last count must leave the fork, for others' sandboxes made since. */
export const ROOM_MARGIN = 8;
/**
 * Whether the fork job may START before the room check answers. The check (two questions to the platform, bounded at
 * 8 s) refuses in words a fork the plan has no room for; the platform enforces the limit either way, so the check is
 * a courtesy, and it was the wait between the tool call and the job's start (door B, run 33-B2: 4.1 s). It goes
 * first only when it could refuse: no recent count, or one that leaves the fork within `ROOM_MARGIN` of the limit.
 * Otherwise the job starts at once and the check runs beside it. Pure.
 */
export function roomFirst(seen: RoomSeen | undefined, count: number, now: number): boolean {
  if (!seen || now - seen.at > ROOM_FRESH_MS) return true;
  if (seen.limit === undefined) return false;
  return seen.live + count + ROOM_MARGIN > seen.limit;
}
/**
 * One question in flight per key: a second asker while the first is unanswered is given the same answer, not a
 * question of its own (the fork that follows a status by a moment joins the count the status asked for). Cleared when it settles.
 */
export function askOnce<T>(flying: Map<string, Promise<T>>, key: string, ask: () => Promise<T>): Promise<T> {
  const held = flying.get(key);
  if (held) return held;
  const asking = ask().finally(() => {
    if (flying.get(key) === asking) flying.delete(key);
  });
  flying.set(key, asking);
  return asking;
}
type Room = Awaited<ReturnType<typeof sandboxRoom>> | undefined;
const roomAsking = new Map<string, Promise<Room>>();
const askRoom = (environment: string, project?: string): Promise<Room> =>
  askOnce(roomAsking, environment, () =>
    Promise.race([sandboxRoom(environment, project).catch(() => undefined), sleep(8000).then(() => undefined)]).then(room => {
      if (room) roomSeen.set(environment, { at: Date.now(), live: room.live.length, ...(room.limit === undefined ? {} : { limit: room.limit }) });
      return room;
    }),
  );
/**
 * Asked ahead by a status of the sandbox, AS IT STARTS, so the count is in by the time the status has answered (the
 * count takes 2 to 3 s; a status takes longer) and the fork that follows starts at once. Never waited for by the status.
 */
function warmRoom(environment: string | undefined, project?: string): void {
  const seen = environment ? roomSeen.get(environment) : undefined;
  if (!environment || !remote.isConnected() || remote.sandboxBackend() !== "raildev" || (seen && Date.now() - seen.at < 60_000)) return;
  void askRoom(environment, project);
}

async function toolFork(input: SliceInput & { count?: number; label?: string; labels?: string[]; size?: string }): Promise<ToolResult> {
  const began = Date.now();
  const options = toOptions({ cwd: input.cwd, instance: input.instance }, DEFAULTS);
  // `sandbox=` still on the call: the by-name step did not turn it into this directory's own base. Never a fork of the home in silence.
  const askedSandbox = typeof (input as { sandbox?: unknown }).sandbox === "string" ? ((input as { sandbox?: string }).sandbox ?? "").trim() : "";
  if (askedSandbox) return { content: [{ type: "text", text: forkNamedRefusal(askedSandbox, Boolean(selfOf() || calls.getStore()?.caller)) }], isError: true };
  if (targetOf({}, options, { only: true }) !== "sandbox") throw new Error('Forking needs the project to be running in a sandbox. Start it there with railway_up target="sandbox", wait for READY, then fork.');
  const site = remote.siteFor(options);
  const saved = remote.record(site);
  if (!saved?.id) throw new Error('There is no sandbox to fork yet. Start one with railway_up target="sandbox".');
  if (remote.sandboxBackend() !== "raildev") throw new Error("Forking a sandbox with its volumes is only available on Railway's development environment for now.");
  if (remote.readJob(site)?.job.state === "running") throw new Error("A railway_up is still starting the sandbox. Wait for railway_status to report READY, then fork: a fork copies the disk as it is at that moment.");
  const named = Array.isArray(input.labels) ? input.labels.map(name => String(name).trim()).filter(Boolean) : [];
  const label = typeof input.label === "string" && input.label.trim() ? input.label.trim() : undefined;
  const asked = typeof input.count === "number" && Number.isFinite(input.count) ? Math.round(input.count) : 1;
  // Refused here, in words, rather than by a job that dies: too many, a name that is taken, a name twice.
  const labels = forkLabels([...(saved.forks ?? []).map(fork => fork.label), ...(saved.forking ?? [])], named.length ? { labels: named } : { count: asked, ...(label ? { label } : {}) });
  const count = labels.length;
  const given = toSandboxSize(input.size);
  // The base's size by name, told by its memory (small and medium have the same vCPUs): what it was asked for, else what it reported.
  const baseSize = sizeNameOf(saved.requested ?? saved.size);
  // Many forks side by side are small unless asked otherwise: each is a whole machine on the host the base runs on.
  const size = given ?? (count > 4 && baseSize !== undefined && baseSize !== "small" ? "small" : undefined);
  const each = size ?? baseSize;
  // The waits between the tool call and the job's start, each marked in the trace (`fork.beforeStart`).
  const marks: Record<string, number | string> = { siteMs: Date.now() - began };
  let at = Date.now();
  await Promise.race([remote.connect().catch(() => {}), sleep(20_000)]);
  marks.connectMs = Date.now() - at;
  at = Date.now();
  // What the plan allows is asked, not assumed; what the host can hold is not ours to see, and is reported per fork if it runs out.
  // The question goes FIRST only when its answer could refuse this fork (`roomFirst`); otherwise the job starts at once and it runs beside it.
  const first = !saved.environment || roomFirst(roomSeen.get(saved.environment), count, Date.now());
  const asking = saved.environment && remote.isConnected() ? askRoom(saved.environment, saved.project) : Promise.resolve(undefined);
  marks.room = first ? "asked first" : "beside the job's start";
  let room = first ? await asking : undefined;
  marks.roomMs = Date.now() - at;
  at = Date.now();
  if (room?.limit !== undefined && room.live.length + count > room.limit) throw new Error(`The plan lets ${room.limit} sandboxes run in this environment at once and ${room.live.length} are running (everyone's count), so at most ${Math.max(0, room.limit - room.live.length)} more can be made; ${count} were asked for. Ask for fewer, or delete forks that are done (railway_down fork=<label>, or keep=<label>).`);
  // One fork job at a time for a checkout: forks an earlier call (a sweep's, or a fork call's) is still making are
  // waited for first, so two jobs never copy the base and write this checkout's record side by side.
  const waitedFor = remote.forksInFlight(site).map(entry => entry.label);
  for (const deadline = Date.now() + MAX_WAIT_SECONDS * 1000; remote.forksInFlight(site).length && Date.now() < deadline; ) await remote.settle(site, undefined, deadline, { failFast: false });
  const already = remote.forksInFlight(site).length;
  marks.earlierForksMs = Date.now() - at;
  at = Date.now();
  remote.startFork(site, named.length ? { labels: named, ...(size ? { size } : {}) } : { count, ...(label ? { label } : {}), ...(size ? { size } : {}) }, labels);
  marks.spawnMs = Date.now() - at;
  trace({ fork: { beforeStart: { ...marks, totalMs: Date.now() - began } } });
  warmForks(site, fork => sandboxChanges({ cwd: input.cwd, instance: input.instance, fork }, true));
  // The job writes each fork's progress as its first act; the view and the text start from it.
  for (const until = Date.now() + 4000; Date.now() < until && remote.forksInFlight(site).length < already + count; ) await remote.nextChange(site, until - Date.now());
  // The count that ran beside the start: for the capacity line, and said if it shows the plan has no room after all.
  if (!first) room = await asking;
  const overAfter = !first && room?.limit !== undefined && room.live.length + count > room.limit ? `THE PLAN MAY REFUSE SOME OF THESE: it lets ${room.limit} sandboxes run in this environment at once and ${room.live.length} were running when this was counted, beside the job's start (the count before it, minutes old, had room). The platform makes the forks it has room for and refuses the rest: railway_status says which came up.` : "";
  // The answer is about the forks. What runs in the base is said from this server's last look there when it has one:
  // a new look is an exec in a sandbox the platform is copying at that very moment (measured: 3 to 4 s of a 4.7 s
  // call, and once it came back with no containers, so the result called the base's services stopped).
  const canvas = await remote.snapshot({ tool: "railway_fork", site, withForks: true, ...(remote.lookedAt(saved) ? { kept: true } : {}) });
  const data = Object.keys(saved.volumes ?? {});
  const memory = each ? SANDBOX_SIZES[each].memoryGB : undefined;
  const lead = [
    `Forking sandbox ${saved.id} ${count === 1 ? "once" : `${count} times at once`} in the background (${labels.length <= 6 ? labels.join(", ") : `${labels[0]} … ${labels.at(-1)}`})${each ? `, each ${each} (${SANDBOX_SIZES[each].cpu} vCPU / ${SANDBOX_SIZES[each].memoryGB} GB)${!given && size ? ", chosen because there are more than 4: pass size to choose" : ""}` : ""}: each fork is a fork of the workspace, code and data together: the code as it is in the sandbox now (what is not committed included) and its own fork of ${data.length ? `the data (${data.join(", ")})` : "any data volumes"}, with the slice started in it. A fork is a sandbox you are not in: read, edit and run in one with the workspace tools and fork=<label>.${already ? ` ${already} fork${already === 1 ? " was" : "s were"} already being made; these are added.` : ""}`,
    `The platform copies one sandbox at a time (about 2 s each), so the last of ${count} exists after about ${Math.round(1.9 * count + 4)} s; each boots and starts its slice as soon as it exists.`,
    `Capacity: ${room?.limit !== undefined ? `the plan allows ${room.limit} running sandboxes in this environment and ${room.live.length} were running before this call` : "the plan's limit could not be read"}.${memory ? ` ${count} fork${count === 1 ? "" : "s"} of ${memory} GB can use up to ${count * memory} GB on the host the base runs on (a 2 GB fork has measured 0.7 GB running Postgres alone and about 1.4 GB running an api slice); that host's free memory is the real ceiling and is not visible from here, so a fork that cannot be placed is reported FAILED with the platform's reason rather than refused in advance.` : ""}`,
    overAfter,
    waitedFor.length ? `Before starting, this call waited for ${waitedFor.length} fork${waitedFor.length === 1 ? "" : "s"} an earlier call was still making (${waitedFor.join(", ")}): they exist too, and railway_status lists them.` : "",
    "Call railway_status once: it returns when every fork is up (or says which failed). railway_sweep waits for them by itself and runs one candidate per fork; railway_run fork=<label> runs one command in one." + " railway_edit fork=<label> changes one fork's code, and nothing done in a fork reaches the base or another fork.",
    // Asked from inside the base (relayed): what a fork is to the host the agent runs under, and where to verify in one.
    calls.getStore()?.caller !== undefined
      ? `${FORK_CARRIES} ${verifyInside(addressesInside(site), { name: "a fork", naming: "fork=<label>" })}`
      : "",
  ].filter(Boolean).join("\n");
  return sandboxResult(canvas, site, lead);
}

/** One candidate per fork, all at once, and the comparison. */
/** How many candidates a sweep was asked for: a list of names, or an object of name to command. Pure. */
export const candidateCount = (given: unknown): number => (Array.isArray(given) ? given.length : given && typeof given === "object" ? Object.keys(given).length : 0);

type SweepInput = SliceInput & { service?: string; candidates?: unknown; command?: string; measure?: string; measure_service?: string; question?: string; timeout_seconds?: number };

/**
 * The sweep, said to be under way from the moment it is asked for until it answers. Its result (and so its own frame)
 * exists only at the end, and most of its time is the forks being taken: the view already open asks this server again
 * meanwhile, and the fork tree it is handed says a sweep is running (`running`), so it draws the forks as they are
 * asked for, taken and started, and each verdict as it lands. (Real threads, S9 at four: 102 s with nothing on screen.)
 */
async function toolSweep(input: SweepInput): Promise<ToolResult> {
  let site: remote.Site | undefined;
  try {
    const options = toOptions({ cwd: input.cwd, instance: input.instance }, DEFAULTS);
    site = targetOf({}, options, { only: true }) === "sandbox" ? remote.siteFor(options) : undefined;
  } catch {
    // What is wrong with the request is the sweep's own to say.
  }
  return site ? remote.noteSweepAsked(site, candidateCount(input.candidates), () => sweepNow(input)) : sweepNow(input);
}

async function sweepNow(input: SweepInput): Promise<ToolResult> {
  const options = toOptions({ cwd: input.cwd, instance: input.instance }, DEFAULTS);
  if (targetOf({}, options, { only: true }) !== "sandbox") throw new Error('A sweep runs in forks of a sandbox, and this project is not running in one. Start it there (railway_up target="sandbox", with volumes={"<database>": "fork"} when the question is about the environment\'s real data), wait for READY, railway_fork with count = the number of candidates, then sweep.');
  const site = remote.siteFor(options);
  const saved = remote.record(site);
  if (!saved?.id) throw new Error('There is no sandbox yet. Start one with railway_up target="sandbox", then railway_fork, then sweep.');
  const template = typeof input.command === "string" ? input.command.trim() : "";
  const question = typeof input.question === "string" ? input.question.replace(/\s+/g, " ").trim().slice(0, 160) : "";
  const candidates = sweepCandidates(input.candidates, template);
  const seconds = Math.max(1, Math.min(600, Math.round(typeof input.timeout_seconds === "number" && Number.isFinite(input.timeout_seconds) ? input.timeout_seconds : 300)));
  const plan = sandboxPlanOf(site, remote.readTarget(site.stateDir, site.instance)?.slice ?? remote.sliceOfArgs(saved.upArgs));
  const serviceName = String(input.service ?? "");
  if (!plan.services.some(candidate => candidate.name === serviceName || candidate.key === serviceName)) throw new Error(`No running service named "${serviceName}". Services in the slice: ${plan.services.map(candidate => candidate.name).join(", ")}.`);
  const measureCommand = typeof input.measure === "string" && input.measure.trim() ? input.measure.trim() : undefined;
  const measureService = typeof input.measure_service === "string" && input.measure_service.trim() ? input.measure_service.trim() : serviceName;
  if (measureCommand && !plan.services.some(candidate => candidate.name === measureService || candidate.key === measureService)) throw new Error(`measure_service: no running service named "${measureService}". Services in the slice: ${plan.services.map(candidate => candidate.name).join(", ")}.`);
  // Whatever is still coming up is waited for here, not sent back to the agent to wait for: the base, then the forks.
  await Promise.all([remote.settle(site, undefined, Date.now() + MAX_WAIT_SECONDS * 1000, { forks: false }), remote.connect()]);
  if (remote.readJob(site)?.job.state !== "succeeded" && remote.readJob(site)) throw new Error("The sandbox's last railway_up did not come up, so there is nothing to fork and sweep. railway_status says why.");
  // The generation the base's code is at, and each existing fork's (asked of each one's own daemon): a fork whose code
  // moved since it was made, or whose base moved, is not what the candidates should be compared on, and is not reused.
  const generationOf = async (fork?: string): Promise<number | undefined> => {
    const channel = channelFor({ cwd: input.cwd, instance: input.instance, ...(fork ? { fork } : {}) });
    if (!channel) return undefined;
    return channel.request("/state", {}, { timeoutMs: 4000 }).then(reply => (reply as { where?: Where }).where?.applied, () => undefined);
  };
  const existing = new Set((remote.record(site)?.forks ?? []).map(fork => fork.id));
  const baseGeneration = existing.size ? await generationOf() : undefined;
  const generations = new Map<string, number | undefined>(await Promise.all((remote.record(site)?.forks ?? []).map(async fork => [fork.id, baseGeneration === undefined ? undefined : await generationOf(fork.label)] as const)));
  // A fork is usable when its slice came up and no candidate has run in it: a candidate leaves its fork used up, a
  // sweep whose candidates did not run (its measure could not) leaves its forks unused, and they are taken again.
  const sorted = () =>
    sweepForks(
      (remote.record(site)?.forks ?? []).map(fork => ({ label: fork.label, id: fork.id, ready: Object.keys(fork.domains).length > 0 && remote.readJob(site, fork.label)?.job.state !== "failed", ...(generations.get(fork.id) === undefined ? {} : { generation: generations.get(fork.id)! }) })),
      remote.readSweep(site)?.rows ?? [],
      baseGeneration,
    );
  const usable = () => ((free: string[]) => (remote.record(site)?.forks ?? []).filter(fork => free.includes(fork.label)))(sorted().free);
  const measure = measureCommand ? { service: measureService, command: measureCommand } : undefined;
  // The measure is tried ONCE, in the base, BEFORE any fork is made: it only reads, and what it says there is the
  // reference every candidate is compared with. A measure that does not run makes no fork and runs nothing. (Door B's
  // try-n-ways run: a measure with wrong SQL made four forks, ran nothing, and the corrected sweep made four more.)
  const tried = measure ? measureTried(await runInSandbox(site, remote.record(site) ?? saved, plan, measureService, measureCommand!, 120, { look: true }).catch(() => undefined), measureService) : undefined;
  if (tried?.state === "failed") return { ...text(tried.said, { sweep: { rows: [], forksMade: 0, measure: "did not run in the base" } }), isError: true };
  // The base could not be asked at all: the measure is tried in ONE fork first, and the rest are made only when it runs.
  const oneFirst = tried?.state === "unknown";
  // Too few unused forks: the missing ones are made by this call (one per candidate still without one), then waited for.
  let made = 0;
  const coming = () => remote.forksInFlight(site).length;
  // Every fork this call asks for, by name: named in this call's result whatever happens next (door B's S9 rerun:
  // four forks a refused sweep had started were in no result).
  const madeLabels: string[] = [];
  const madeNow = () => madeLabels.map(label => remote.readForkProgress(site, label) ?? { label, step: "queued" });
  /**
   * The sweep makes what it lacks itself and waits until NONE of them is still coming up: a fork that fails does not
   * end the wait for the others (the wait returns early to say so; it is entered again), and what failed is made
   * again once. True when there is an unused, ready fork for each of `count` candidates.
   */
  const ensure = async (count: number): Promise<boolean> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const need = forksToMake(count, usable().length, coming());
      if (need > 0) {
        const known = new Set(remote.forkProgress(site).map(entry => entry.label));
        const forked = await toolFork({ cwd: input.cwd, instance: input.instance, count: need, label: "sweep" });
        madeLabels.push(...remote.forkProgress(site).map(entry => entry.label).filter(label => !known.has(label) && !madeLabels.includes(label)));
        if (forked.isError) throw new Error(forked.content[0]?.text ?? "the forks could not be made");
        made += need;
      }
      const deadline = Date.now() + MAX_WAIT_SECONDS * 1000;
      while (coming() && Date.now() < deadline) await remote.settle(site, undefined, deadline, { failFast: false });
      if (usable().length >= count) return true;
    }
    return false;
  };
  const names = candidates.map(candidate => candidate.name);
  if (!(await ensure(oneFirst ? 1 : names.length))) return { ...text(forksShortSaid({ wanted: oneFirst ? 1 : names.length, ready: usable().map(fork => fork.label), made: madeNow() }), { sweep: { rows: [], forksMade: madeNow() } }), isError: true };
  const before = remote.readSweep(site);
  let fresh = remote.record(site) ?? saved;
  const taken = new Map<string, { id: string; label: string }>();
  const pairs: Array<{ candidate: string; fork: string }> = [];
  /** The next candidates take unused forks; a row an earlier sweep left for a fork taken now (it ran nothing there) is replaced by this one's. */
  const take = (wanted: string[]): Array<{ candidate: string; fork: string }> => {
    fresh = remote.record(site) ?? saved;
    const free = usable().filter(fork => !taken.has(fork.label));
    const more = assign(wanted, free.map(fork => fork.label));
    for (const pair of more) taken.set(pair.fork, free.find(fork => fork.label === pair.fork)!);
    pairs.push(...more);
    return more;
  };
  const kept = (): SweepRow[] => (before?.rows ?? []).filter(old => (fresh.forks ?? []).some(fork => fork.id === old.sandbox) && ![...taken.values()].some(fork => fork.id === old.sandbox));
  const started = Date.now();
  // With no measure, what the base's containers are is still read while the candidates run (for the view).
  const reference: Promise<unknown> = measure ? Promise.resolve() : remote.containersIn(site, fresh, { fresh: true }).then(() => undefined, () => undefined);
  const rows: SweepRow[] = [];
  const landed = (row: SweepRow): SweepRow => {
    rows.push(row);
    // Each verdict is on record (and on the comparison view) the moment it exists, not when the slowest candidate ends.
    remote.writeSweep(site, { at: new Date().toISOString(), service: serviceName, command: template || `${candidates.length} commands, one per candidate`, ...(question ? { question } : {}), rows: [...kept(), ...rows], wallMs: Date.now() - started, sumMs: rows.reduce((sum, entry) => sum + (entry.result.ms ?? 0), 0) });
    progress?.(`${rows.length} of ${candidates.length}: ${row.fork} ${row.result.candidate} ${row.result.label}`, rows.length, candidates.length);
    return row;
  };
  let base: string | undefined = tried?.state === "ok" ? tried.base : undefined;
  let baseFrom = "the base";
  let stoppedAtOne = "";
  const runPair = async ({ candidate, fork }: { candidate: string; fork: string }): Promise<SweepRow> => {
      const record = taken.get(fork)!;
      const box = remote.boxOf(site, fork)!;
      const asked = candidates.find(entry => entry.name === candidate)!;
      const command = asked.command;
      // The fork's own daemon: the candidate's edits are made there, its build barrier is passed, and the generation
      // the command then runs under is the row's. A fork with no daemon (made the old way) has no generation to name.
      const channel = channelFor({ cwd: input.cwd, instance: input.instance, fork });
      const under: { generation?: number; edited?: string[] } = {};
      const stopped = (label: string, note: string): SweepRow => landed({ fork, sandbox: record.id, ...under, result: { candidate, verdict: "error", label, note: note.replace(/\s+/g, " ").slice(0, 400), at: new Date().toISOString() } });
      try {
        let needs = 0;
        if (asked.edits) {
          if (!channel) return stopped("Not run", "this fork has no workspace daemon to make the candidate's edits in; nothing was changed or run in it");
          const edited = await fileTool("railway_edit", { fork, edits: asked.edits }, channel, seenNow());
          if (edited.isError || edited.structured.ok === false) return stopped("Not run", `the candidate's edits were refused, so nothing was changed or run in this fork: ${edited.text.split("\n").slice(1).join(" ")}`);
          needs = Number(edited.structured.generation) || 0;
          under.edited = pathsOf({ edits: asked.edits });
        }
        if (channel) {
          const waited = await channel.request("/wait", { needs, timeoutSec: 900 }, { timeoutMs: (900 + 30) * 1000 }).then(reply => reply as { where: Where; buildFailed?: { generation: number; service?: string; lines?: string[] }; timedOut?: boolean }, () => undefined);
          if (waited?.buildFailed) return stopped(devFailure(waited.buildFailed) ? "Dev server failed" : "Build failed", `${devFailure(waited.buildFailed) ?? `generation ${waited.buildFailed.generation} failed to build${waited.buildFailed.service ? ` (${waited.buildFailed.service})` : ""}`} in this fork, so the command was not run: ${(waited.buildFailed.lines ?? []).slice(-3).join(" | ")}`);
          if (waited?.timedOut) return stopped("Not run", `this fork was still building generation ${waited.where.generation} after ${900} s, so the command was not run on it`);
          if (waited) under.generation = waited.where.applied;
        }
        const ran = await runInSandbox(site, box, plan, serviceName, command, seconds, { fork, guard: true, ...(measure ? { measure, before: true } : {}) });
        if (ran.exitCode === undefined) return landed({ fork, sandbox: record.id, ...under, result: { candidate, verdict: "error", label: ran.problem?.startsWith("not run") ? "Not run" : "No result", note: `${ran.problem ?? "no result"}${ran.before && ran.before.exitCode !== 0 ? `: ${tailOf(ran.before.output, 3, 300).replace(/\s+/g, " ")}` : ""}`, ms: ran.ms, at: new Date().toISOString() } });
        // The base's own answer (taken before any fork was made) is the reference; when the base could not be asked, the fork's own before the candidate is.
        if (measure && ran.exitCode === 0 && tried?.state !== "ok") {
          base ??= ran.before?.output.trim();
          baseFrom = "each fork before its candidate (the base could not be measured)";
        }
        const now = ran.measure?.exitCode === 0 ? ran.measure.output.trim() : undefined;
        return landed({ fork, sandbox: record.id, ...under, result: verdictOf({ candidate, exitCode: ran.exitCode, output: ran.output, ms: ran.ms, ...(measure && ran.exitCode === 0 ? { measure: { base: inBaseOr(base, ran.before?.output), now } } : {}) }) });
      } catch (error) {
        return landed({ fork, sandbox: record.id, ...under, result: { candidate, verdict: "error", label: "No result", note: (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 240), at: new Date().toISOString() } });
      }
  };
  await remote.noteSweep(site, (async (): Promise<SweepRow[]> => {
    if (!oneFirst) return Promise.all(take(names).map(runPair));
    const first = await runPair(take(names.slice(0, 1))[0]!);
    if (ranNothing(first) && /the measurement did not run/.test(first.result.note ?? "")) {
      stoppedAtOne = `The measure could not be tried in the base (${tried?.state === "unknown" ? tried.why : ""}), so it was tried in ONE fork first (${first.fork}), and it did not run there: no other fork was made and no candidate was run. That fork is unused and the next sweep reuses it.`;
      return [first];
    }
    if (names.length === 1) return [first];
    if (!(await ensure(names.length - 1))) {
      stoppedAtOne = `Only the first candidate was run. ${forksShortSaid({ wanted: names.length - 1, ready: usable().map(fork => fork.label), made: madeNow() }).replace(/^NO CANDIDATE WAS RUN: /, "For the other candidates, ")}`;
      return [first];
    }
    return [first, ...(await Promise.all(take(names.slice(1)).map(runPair)))];
  })());
  await reference;
  // The rows in the order the candidates were given, whatever order they finished in.
  rows.sort((a, b) => pairs.findIndex(pair => pair.fork === a.fork) - pairs.findIndex(pair => pair.fork === b.fork));
  const sweep: Sweep = {
    at: new Date().toISOString(),
    service: serviceName,
    command: template || `${candidates.length} commands, one per candidate`,
    ...(question ? { question } : {}),
    ...(measureCommand && base !== undefined ? { measure: { service: measureService, command: measureCommand, base } } : {}),
    rows: [...kept(), ...rows],
    wallMs: Date.now() - started,
    sumMs: rows.reduce((sum, row) => sum + (row.result.ms ?? 0), 0),
  };
  remote.writeSweep(site, sweep);
  // The base was looked at by this very call (the measure tried there, or `reference`): the comparison is drawn from
  // that look, not from one more exec after the last candidate has ended.
  const canvas = await remote.snapshot({ tool: "railway_sweep", site, withForks: true, ...(remote.lookedAt(fresh) ? { kept: true } : {}) });
  await forkCode(canvas, input, false);
  const shown = onScreen("railway_sweep", canvas.mode);
  const truth = canvas.data ? dataTruthLine(canvas.data).split(" A question about")[0]! : "";
  const notRun = measure && rows.every(row => row.result.label === "Not run") ? `The measurement did not run, so no candidate was run and every fork is still unused: the next sweep reuses them and makes none. Fix the measure command (try it with railway_run service="${measureService}"), then sweep again.` : "";
  const forksSaid = sweepForksSaid({ taken: pairs.map(pair => pair.fork), made: pairs.filter(pair => !existing.has(taken.get(pair.fork)!.id)).map(pair => pair.fork), moved: sorted().moved, ...(baseGeneration === undefined ? {} : { baseGeneration }) });
  // A fork this call made and gave no candidate (one made again after another failed, one that failed): named, with what becomes of it.
  const idleMade = madeNow().filter(fork => !pairs.some(pair => pair.fork === fork.label));
  const body = [forksSaid, idleMade.length ? forksMadeSaid(idleMade) : "", stoppedAtOne, ...describeSweep({ ...sweep, rows }), measure && base !== undefined && baseFrom !== "the base" ? `The measurement's reference is ${baseFrom}.` : "", stoppedAtOne ? "" : notRun, truth ? `The base: ${truth}` : "", "Keep one and delete the rest in one call: railway_down keep=<fork>.", shown].filter(Boolean).join("\n");
  return text(body, { on_screen: shown, sweep: { rows: rows.map(row => ({ fork: row.fork, ...(row.generation === undefined ? {} : { generation: row.generation }), ...(row.edited ? { edited: row.edited } : {}), ...row.result })) }, ...(canvas as unknown as Record<string, unknown>) });
}

/** The reference a fork's measurement is compared with: the base's, else its own before the candidate. */
const inBaseOr = (base: string | undefined, own: string | undefined): string => base ?? own?.trim() ?? "";

// ---- the workspace path, beside the old one -------------------------------------------------------------------


/**
 * SEAM(sandbox-client owner, the held connection): the channel to the daemon of the workspace a call is aimed at, or
 * undefined when none is attached. src/ will provide it; a test hands in a stand-in daemon.
 */
let handed: ((input: Record<string, unknown>) => Channel | undefined) | undefined;
export const setWorkspaceChannels = (provider: ((input: Record<string, unknown>) => Channel | undefined) | undefined): void => void (handed = provider);

/**
 * The channel to the daemon of the workspace a call is aimed at. The local target: the daemon on this machine, on its
 * Unix socket (src/apply-client.ts `requestServer`; each request carries an id, so a retry does nothing twice). A
 * sandbox: the held connection, when src/ has one to hand in (SEAM above).
 */
function channelFor(input: Record<string, unknown>): (Channel & { sandboxId?: string }) | undefined {
  if (handed) return handed(input);
  // Any sandbox of the environment, by name or id: resolved through the platform when the request is made.
  if (named(input)) {
    return {
      async request(route, body, options) {
        return (await reach(input)).channel.request(route, body, options);
      },
    };
  }
  let local = false;
  let stateDir = "";
  try {
    const options = toOptions({ cwd: input.cwd as string | undefined, instance: input.instance as string | undefined }, DEFAULTS);
    local = !input.sandbox && !input.fork && targetOf(input as SliceInput, options) === "local";
    stateDir = stateDirOf(options.cwd);
  } catch (error) {
    // Both a local slice and a sandbox, and nothing chooses: the tool answers with the question, not with "no workspace".
    if (error instanceof WhichTarget) throw error;
    return undefined;
  }
  if (!local) {
    // A sandbox of this checkout: its base, or the fork a label names; home follows a keep. One held connection each.
    try {
      const options = toOptions({ cwd: input.cwd as string | undefined, instance: input.instance as string | undefined }, DEFAULTS);
      if (targetOf(input as SliceInput, options) !== "sandbox" || remote.sandboxBackend() !== "raildev") return undefined;
      const site = remote.siteForChannel(options);
      const fork = typeof input.fork === "string" && input.fork.trim() && input.fork !== "base" ? input.fork.trim() : undefined;
      const box = remote.boxOf(site, fork);
      const environment = box?.environment ?? remote.record(site)?.environment;
      if (!box || !environment) return undefined;
      return channelOf({ sandboxId: box.id, environmentId: environment, projectDir: `/work/${site.slug}` }, { name: box.name, ...(fork ? { fork } : {}) }, () => remote.connect());
    } catch {
      return undefined;
    }
  }
  return {
    async request(route, body, asked) {
      const id = randomBytes(8).toString("hex");
      let answer = await requestServer(stateDir, route, body, id);
      // `up` returns a moment before the daemon it started is listening: its record appearing is waited for (the
      // directory is watched), for at most 15 s and never longer than the caller's own bound, and the same request id
      // is sent again. (Live runs 4 and 5: a status of a directory with nothing running waited these 15 s for a daemon
      // that was never going to be there, after its answer was already written.)
      for (const until = Date.now() + Math.min(15_000, asked?.timeoutMs ?? 15_000); !answer && Date.now() < until; ) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(done, Math.min(1000, Math.max(0, until - Date.now())));
          let watcher: ReturnType<typeof watch> | undefined;
          function done(): void {
            clearTimeout(timer);
            watcher?.close();
            resolve();
          }
          try {
            watcher = watch(stateDir, done);
          } catch {
            // The timer covers it.
          }
        });
        answer = await requestServer(stateDir, route, body, id);
      }
      if (!answer) throw new Error(NO_LOCAL_DAEMON);
      const locked = answer.status !== 200 ? lockedWords("for this directory", route, answer.reply) : undefined;
      if (locked) throw new Error(locked);
      if (answer.status !== 200) throw new Error(`The workspace daemon refused ${route} (${answer.status}): ${String((answer.reply as { error?: unknown } | null)?.error ?? JSON.stringify(answer.reply)).slice(0, 400)}`);
      return answer.reply;
    },
  };
}
/**
 * What this server remembers of the files each caller has seen. A call relayed from inside a sandbox is another
 * caller: its edits must carry the hashes IT saw, never the ones a thread on this machine did.
 */
const memories = new Map<string, Seen>();
function seenNow(): Seen {
  const caller = calls.getStore()?.caller ?? "";
  let memory = memories.get(caller);
  if (!memory) memories.set(caller, (memory = new Seen()));
  return memory;
}

// ---- any sandbox of the environment, by name or id (mcp/sandboxes.ts) ---------------------------------------------------

const named = (input: { sandbox?: unknown }): string => (typeof input.sandbox === "string" ? input.sandbox.trim() : "");

/** The sandbox a call names: looked up among the environment's live sandboxes (one query, shared by calls made together), with the channel to its daemon. */
async function reach(input: Record<string, unknown>): Promise<{ facts: Listed; environment: string; site: remote.Site; live: Listed[]; home: boolean; projectDir: string; channel: Channel & { sandboxId: string } }> {
  const asked = named(input);
  if (typeof input.fork === "string" && input.fork.trim()) throw new Error("Give sandbox (any sandbox of the environment, by its name or id) or fork (a fork of your home, by its label), not both.");
  if (remote.sandboxBackend() !== "raildev") throw new Error("A sandbox can be named only where the platform names sandboxes: Railway's development environment, for now. This server's sandboxes are elsewhere.");
  const site = remote.siteFor(toOptions({ cwd: input.cwd as string | undefined, instance: input.instance as string | undefined }, DEFAULTS));
  const environment = remote.environmentOf(site);
  if (!environment) throw new Error(`Which environment "${asked}" would be in is not known here: this directory has no record of one. Start the server with RLOCAL_RAILWAY_ENVIRONMENT=<environment id>, or run railway_up here once.`);
  await remote.connect();
  const live = await liveIn(environment);
  const saved = remote.record(site);
  let facts: Listed;
  try {
    facts = pick(asked, live);
  } catch (error) {
    // Not running. If it is one this checkout knew, or a whole id, say what became of it (S7: resume starts here).
    if (!(error instanceof NoSuchSandbox) || /is the start of/.test(error.message)) throw error;
    const known = [saved, ...(saved?.forks ?? [])].find(box => box?.id && (box.id === asked || box.name === asked));
    const id = known?.id ?? (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(asked) ? asked.toLowerCase() : undefined);
    const captures = await capturesIn(environment);
    const held = captures.some(entry => entry.sourceSandboxName === asked || (id && (entry.sourceSandboxId === id || entry.key === `teardown.${id}`)));
    // Never heard of anywhere: the plain refusal. Known here or to the platform's captures: what became of it.
    if (!known && !id && !held) throw error;
    throw new NoSuchSandbox(`${goneWords({ ...(id ? { id } : {}), name: known?.name ?? (id ? undefined : asked) }, captures)} To carry on from what is left of it: railway_up target="sandbox" resume="${asked}". ${error.message.replace(/^No running sandbox is named[^.]*\. /, "")}`);
  }
  const fork = saved?.id === facts.id ? undefined : saved?.forks?.find(candidate => candidate.id === facts.id)?.label;
  const target = remote.readTarget(site.stateDir, site.instance);
  const home = target?.target === "sandbox" && (target.home ? fork === target.home : saved?.id === facts.id);
  // Where its workspace is: this checkout's own sandboxes are where this checkout put them; any other says so itself.
  const own = saved?.id === facts.id || fork !== undefined;
  const projectDir = await projectDirOf(environment, facts.id, own ? `/work/${site.slug}` : undefined, `/work/${site.slug}`);
  return { facts, environment, site, live, home, projectDir, channel: channelOf({ sandboxId: facts.id, environmentId: environment, projectDir }, { name: facts.name, ...(fork ? { fork } : {}) }) };
}

/**
 * The environment's running sandboxes, each asked what it is doing, in words: what a thread that has just arrived can
 * pick up (design 6.4). Empty when there is no environment to ask about, or this server is not aimed at one.
 */
/** Requests one address once: any HTTP status is an answer; an error or no answer in time is none. */
async function answers(url: string, fetcher: typeof fetch = fetch, timeoutMs = 8000): Promise<{ status?: number; error?: string }> {
  try {
    const answer = await fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    await answer.arrayBuffer().catch(() => {});
    return { status: answer.status };
  } catch (error) {
    const said = error instanceof Error ? (error.name === "TimeoutError" || error.name === "AbortError" ? `no answer in ${Math.round(timeoutMs / 1000)} s` : ((error as { cause?: { code?: string } }).cause?.code ?? error.message)) : String(error);
    return { error: String(said).slice(0, 80) };
  }
}

/**
 * A sandbox that did not answer an exec: its public addresses are requested, the platform's listing and the
 * environment's captures are asked (each for a bounded time), and the one fact that follows is said (`silentWords`).
 * "" when the sandbox has no public address to ask (the caller's own words stand).
 */
export async function sandboxSilence(error: remote.Unreachable, ask: { fetcher?: typeof fetch; listed?: () => Promise<Listed[] | undefined>; captures?: () => Promise<Array<{ key: string; createdAt: string; sourceSandboxId?: string | null; sourceSandboxName?: string | null }> | undefined> } = {}): Promise<string> {
  const box = error.box;
  const urls = Object.entries(box.domains ?? {}).filter(([name]) => name !== "canvas").map(([name, domain]) => ({ name, url: `https://${String(domain).split("@")[0]}/` }));
  if (!urls.length) return "";
  const environment = box.environment;
  const listing = ask.listed ?? (async () => (environment && remote.sandboxBackend() === "raildev" && remote.isConnected() ? liveIn(environment) : undefined));
  const saves = ask.captures ?? (async () => (environment && remote.sandboxBackend() === "raildev" && remote.isConnected() ? capturesIn(environment) : undefined));
  const [addresses, live, captures] = await Promise.all([
    Promise.all(urls.map(async entry => ({ ...entry, ...(await answers(entry.url, ask.fetcher)) }))),
    within(listing().catch(() => undefined), 8000, undefined),
    within(saves().catch(() => undefined), 8000, undefined),
  ]);
  const mine = captures?.filter(capture => capture.sourceSandboxId === box.id || capture.key === `teardown.${box.id}` || (box.name && capture.sourceSandboxName === box.name)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const size = box.size ? `${box.size.cpu} vCPU / ${(box.size.memoryMb / 1024).toFixed(1)} GB` : box.requested ? `${box.requested.cpu} vCPU / ${box.requested.memoryGB} GB` : undefined;
  return silentWords({ who: box.name ? `${box.name} (${box.id.slice(0, 8)})` : box.id, exec: error.detail || "no answer", addresses, ...(live === undefined ? {} : { listed: live.find(sandbox => sandbox.id === box.id)?.status ?? "" }), ...(size ? { size } : {}), ...(mine ? { captures: mine } : {}) });
}

/** How long the listing of the environment's sandboxes may take inside another answer: each sandbox, and all of it. */
// The per-sandbox times fit inside the listing's own (LISTING_LIMIT_MS, 8 s) with the platform's list (0.5 s measured)
// before them: 3 s to read where a sandbox keeps its workspace, 4 s for its daemon's answer. A bound of 8 s for the
// read alone (as it was) let one slow read use the whole listing's time, and then no sandbox was described at all.
const LISTING_EACH_MS = 4000;
const LISTING_LOCATE_MS = 3000;
const LISTING_LIMIT_MS = 8000;

/** `work`'s answer, or `otherwise` when it has not come within `ms`. The work is left to end by itself. */
export function within<T>(work: Promise<T>, ms: number, otherwise: T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(otherwise), ms);
    work.then(
      value => (clearTimeout(timer), resolve(value)),
      error => (clearTimeout(timer), reject(error)),
    );
  });
}

/**
 * Looks again, every `pauseMs`, while `waiting(seen)` holds and `deadline` has not come: for a state only looking can
 * see change (a container passing its health check has no file to watch). Returns the last look and whether the wait
 * ran to its limit.
 */
export async function lookUntil<T>(first: T, look: () => Promise<T>, waiting: (seen: T) => boolean, deadline: number, pauseMs = 3000, onLook?: (seen: T) => void): Promise<{ seen: T; limit: boolean; looks: number }> {
  let seen = first;
  let looks = 0;
  while (waiting(seen)) {
    const left = deadline - Date.now();
    if (left <= 0) return { seen, limit: true, looks };
    await new Promise(resolve => setTimeout(resolve, Math.min(pauseMs, left)));
    seen = await look();
    looks += 1;
    onLook?.(seen);
  }
  return { seen, limit: false, looks };
}

/** The start has ended and did not fail, yet a service is still inside its health check's start period. */
const stillStarting = (canvas: Pick<Canvas, "phase" | "job">): boolean => canvas.phase === "starting" && canvas.job?.state !== "running";

/** The listing when its bounded time ran out: the platform's own list if that much was read, each sandbox said to be not asked; else that nothing was listed. Pure. */
export function lateListing(live: Parameters<typeof describeRows>[0] extends Array<infer R> ? Array<Omit<R, "doing">> | undefined : never, labels: Record<string, string>, limitMs: number, inside: boolean, minting = false): string {
  const seconds = Math.round(limitMs / 1000);
  // A server that has just started is still obtaining its token for the platform: said as that, since it is not the platform being slow and it passes by itself.
  if (!live && minting) return `The environment's sandboxes are not listed yet: this server has just started and is still obtaining its token for the platform (more than ${seconds} s so far), so nothing has been asked. That is not a statement that there are none: railway_status again in a few seconds lists them.`;
  if (!live) return `The environment's sandboxes were not listed: asking took more than ${seconds} s, so nothing is said here about them (that is not a statement that there are none).`;
  const rows = live.map(sandbox => ({ ...sandbox, ...(labels[(sandbox as { id: string }).id] ? { label: labels[(sandbox as { id: string }).id]! } : {}), doing: {} })) as Parameters<typeof describeRows>[0];
  return `${describeRows(rows, { inside })}\nThis is the platform's list only: what each sandbox is doing (branch, generation) was not read, because asking them took more than ${seconds} s. railway_status again, or railway_status sandbox="<name>", asks.`;
}

/**
 * One asking shared by everyone who wants the same answer within a few seconds: a status starts the listing while its
 * local look is still going (below), and takes that same answer when the look ends. Exported for its test.
 */
const listingsAsked = new Map<string, { at: number; answer: Promise<string> }>();
export function sharedAsking(key: string, ask: () => Promise<string>, forMs = 10_000, held = listingsAsked): Promise<string> {
  const had = held.get(key);
  if (had && Date.now() - had.at < forMs) return had.answer;
  const answer = ask();
  answer.catch(() => {});
  held.set(key, { at: Date.now(), answer });
  return answer;
}

/** How long a status's local look may go on before the environment's listing is started beside it (live run 4: the listing's 8 s began only after a 15 s look). */
const LISTING_BESIDE_MS = 1500;

/**
 * A listing that ran out of its time said "railway_status again asks". The answer kept for sharing must then be the
 * asking that is STILL GOING, not the late words (live run 6: the second status, asked at once, was handed the same
 * late list from the share). The next asker waits for it, bounded again, and gets the late words only if it is late again.
 */
export function keepAsking(key: string, going: Promise<string>, late: string, limitMs: number, held = listingsAsked): void {
  const answer = within(going.catch(() => late), limitMs, late);
  held.set(key, { at: Date.now(), answer });
}

const listingKey = (options: Options): string => `${options.cwd}|${options.instance ?? ""}`;
const environmentListing = (options: Options): Promise<string> => sharedAsking(listingKey(options), () => listEnvironment(options));

async function listEnvironment(options: Options): Promise<string> {
  if (remote.sandboxBackend() !== "raildev") return "";
  // The bound covers everything this does, the reading of the project's file included (it is synchronous and was outside the bound).
  const began = Date.now();
  let site: remote.Site;
  try {
    site = remote.siteFor(options);
  } catch {
    return "";
  }
  const environment = remote.environmentOf(site);
  if (!environment) return "";
  try {
    // An aside to the answer, never the answer: it is given a bounded time (S5: it made a first status take 33 s).
    let live: Awaited<ReturnType<typeof liveIn>> | undefined;
    let labels: Record<string, string> = {};
    // Where a listing's time goes, for whoever measures (the trace; nothing is said of it in the answer): the token and
    // target, the platform's list, then per sandbox the read that locates its workspace and its daemon's own answer.
    const timings: { connectMs?: number; liveMs?: number; rows: Array<{ id: string; locateMs: number; stateMs?: number }> } = { rows: [] };
    const listed = (async () => {
      await remote.connect();
      timings.connectMs = Date.now() - began;
      live = await liveIn(environment);
      timings.liveMs = Date.now() - began - timings.connectMs;
      const saved = remote.record(site);
      labels = Object.fromEntries([...(saved?.id ? [[saved.id, "base"]] : []), ...(saved?.forks ?? []).map(fork => [fork.id, fork.label])]) as Record<string, string>;
      const rows = await survey(live, environment, `/work/${site.slug}`, { labels, timeoutMs: LISTING_EACH_MS, locateMs: LISTING_LOCATE_MS, timed: row => timings.rows.push({ ...row, id: row.id.slice(0, 8) }) });
      trace({ listing: timings, ms: Date.now() - began });
      return describeRows(rows, { inside: calls.getStore()?.caller !== undefined });
    })();
    listed.catch(() => {});
    const late = "\u0000late";
    const got = await within(listed, Math.max(1000, LISTING_LIMIT_MS - (Date.now() - began)), late);
    if (got !== late) return got;
    // The platform's list came back and the sandboxes' own answers did not all: the list is given, with what was not asked said.
    const said = lateListing(live, labels, LISTING_LIMIT_MS, calls.getStore()?.caller !== undefined, !remote.isConnected());
    keepAsking(listingKey(options), listed, said, LISTING_LIMIT_MS);
    return said;
  } catch (error) {
    return `The environment's sandboxes could not be listed: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 240)}`;
  }
}

/**
 * What changed in a sandbox, for a status result and the app's strip: asked of the sandbox's daemon, kept briefly. A
 * view that refreshes itself never waits for it (it shows what the last call learned); the agent's own call waits a
 * bounded while, and says nothing about changes when the daemon cannot answer about git.
 */
const changesKept = new Map<string, { at: number; changes: Awaited<ReturnType<typeof changesOf>> }>();
const changesAsking = new Map<string, Promise<Awaited<ReturnType<typeof changesOf>> | undefined>>();
async function sandboxChanges(input: Record<string, unknown>, view: boolean): Promise<Awaited<ReturnType<typeof changesOf>> | undefined> {
  const channel = handed ? undefined : channelFor(input);
  if (!channel?.sandboxId) return undefined;
  const kept = changesKept.get(channel.sandboxId);
  if (kept && Date.now() - kept.at < (view ? 15_000 : 2000)) return kept.changes;
  // One request per sandbox at a time: a call that asks while another's is in flight (the fork tree's line beside the status's own) joins it.
  const id = channel.sandboxId;
  const asking =
    changesAsking.get(id) ??
    (flight => (changesAsking.set(id, flight), flight))(
      changesOf(channel)
        .then(
          changes => (changesKept.set(id, { at: Date.now(), changes }), changes),
          () => undefined,
        )
        .finally(() => changesAsking.delete(id)),
    );
  return view ? kept?.changes : Promise.race([asking, sleep(20_000).then(() => kept?.changes)]);
}

/**
 * The fork tree's line about code: each ready fork against the base, both read from their own repositories through
 * their daemons (one /git each, all at once, kept as sandboxChanges keeps them). A view never waits; the agent's call
 * waits at most FORK_CODE_MS for the lot, and a sandbox that has not answered by then gets no line.
 */
const FORK_CODE_MS = 2500;
async function forkCode(canvas: Canvas, input: { cwd?: unknown; instance?: unknown }, view: boolean): Promise<void> {
  const tree = canvas.forkTree;
  const ready = tree?.forks.filter(fork => fork.state === "ready" && fork.id) ?? [];
  if (!tree || ready.length === 0) return;
  const ask = (fork?: string) => Promise.race([sandboxChanges({ cwd: input.cwd, instance: input.instance, ...(fork ? { fork } : {}) }, view).catch(() => undefined), sleep(FORK_CODE_MS).then(() => undefined)]);
  const [base, ...theirs] = await Promise.all([ask(), ...ready.map(fork => ask(fork.label))]);
  ready.forEach((fork, at) => {
    const line = codeAgainstBase(base, theirs[at]);
    if (line) fork.differs = [line, ...fork.differs];
  });
}

/**
 * While a fork job runs, this server opens its connection to each fork as the fork comes up, by asking it the question
 * the next railway_status will ask (its /git, kept as sandboxChanges keeps it). Without it the first status after the
 * forks are up waits for a new connection to every fork (measured: 2.3 s of a 3.6 s call, against 0.36 s on a held
 * one, and under a 2.5 s bound that drops the line when the connection is slower). Nothing waits for it; it ends with
 * the job, or at the limit. `deps` are a test's.
 */
export function warmForks(
  site: remote.Site,
  ask: (label: string) => Promise<unknown>,
  deps: { progress?: () => { label: string; step: string }[]; inFlight?: () => number; everyMs?: number; limitMs?: number } = {},
): { stop(): void } {
  const progress = deps.progress ?? (() => remote.forkProgress(site));
  const inFlight = deps.inFlight ?? (() => remote.forksInFlight(site).length);
  const asked = new Set<string>();
  const until = Date.now() + (deps.limitMs ?? 10 * 60_000);
  const look = (): void => {
    // Once when its slice is starting (the daemon is up before the slice is) and once when it is ready: the first can be too early.
    for (const entry of progress()) {
      if (entry.step !== "starting" && entry.step !== "ready") continue;
      const key = `${entry.label} ${entry.step}`;
      if (asked.has(key)) continue;
      asked.add(key);
      void Promise.resolve()
        .then(() => ask(entry.label))
        .catch(() => undefined);
    }
    if (Date.now() >= until || inFlight() === 0) clearInterval(timer);
  };
  const timer = setInterval(look, deps.everyMs ?? 1000);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

/** The phase a status answer reports, read back from what it hands the model. */
const snapshotPhase = (answer: ToolResult): string => String((answer.structuredContent as { phase?: unknown } | undefined)?.phase ?? "");

/** railway_status sandbox=<name>: one sandbox, whoever started it, from the platform and from its own daemon. One call for a newcomer. */
async function namedStatus(input: Record<string, unknown>): Promise<ToolResult> {
  const reached = await reach(input);
  const { facts } = reached;
  let doing: Doing;
  let homeSaid = "";
  // Made by this checkout (its record, a fork of it, the caller's own home or a fork of that), or not: a sandbox that is not says so first.
  const caller = calls.getStore()?.caller ?? selfOf()?.id;
  const ours = remote.isOurs(facts, new Set([...remote.madeHere(reached.site), ...(caller ? [caller] : [])]), reached.home);
  try {
    const state = (await reached.channel.request("/state", {}, { timeoutMs: 20_000 })) as { where: Where; lock?: string; step?: Doing["step"] };
    homeSaid = describeHome(homeStateOf(state), "status", ours ? undefined : nameOf(facts));
    doing = { where: state.where, ...(state.lock ? { lock: state.lock } : {}), ...(state.step ? { step: state.step } : {}) };
  } catch (error) {
    doing = { error: error instanceof Error ? error.message : String(error) };
  }
  const changes = doing.where?.branch ? await changesOf(reached.channel).catch(() => undefined) : undefined;
  const call = `sandbox="${facts.name ?? facts.id.slice(0, 8)}"`;
  const previews = (facts.domains ?? []).map(domain => `https://${domain.domain}`);
  const lines = [
    ours ? "" : remote.notOursLead(nameOf(facts)),
    homeSaid,
    namedHomeLine({ name: nameOf(facts), id: facts.id, call }, reached.home, caller ? { id: caller, name: reached.live.find(each => each.id === caller)?.name ?? caller.slice(0, 8) } : undefined),
    doing.where ? whereLine(doing.where) : "",
    [lineageWords(reached.live, facts), doingWords({ status: facts.status, doing })].filter(Boolean).join("; ") + ".",
    changes ? describeChanges(changes) : "",
    previews.length ? `Addresses: ${previews.join(", ")}.` : "",
    doing.where ? `railway_check ${call} proves its wiring on the generation that is live; railway_run ${call} runs a command there.` : "",
  ];
  const body = lines.filter(Boolean).join("\n");
  return text(body, { sandbox: { id: facts.id, ...(facts.name ? { name: facts.name } : {}), status: facts.status, ...(facts.sourceSandboxId ? { sourceSandboxId: facts.sourceSandboxId } : {}) }, ...(doing.where ? { where: doing.where } : {}), ...(doing.lock ? { lock: doing.lock } : {}), home: caller ? caller === facts.id : reached.home, ours });
}

// ---- the relay's client end (mcp/inside.ts): this server answers tool calls made inside the sandbox ------------------

const relays = new Map<string, { serving: Serving; site: remote.Site; box: { id: string; environment: string }; projectDir: string; lending?: Promise<Lending | undefined> }>();

/**
 * Lends the stream a relay holds (decision fork-job-borrows-the-servers-stream): the SAME connection object, on a unix
 * socket, so the fork job sends its requests to the base over a stream that is already open. The path is noted for
 * the job (mcp/remote.ts) only once the socket listens. A failure to listen is nothing: the job opens its own stream.
 * `lend` and `pathFor` are src/connection.ts's; a test hands in others.
 */
export function lendRelay(sandboxId: string, connection: Parameters<typeof lendConnection>[0], lend: typeof lendConnection = lendConnection, pathFor: (sandboxId: string) => string = lentPathFor): Promise<Lending | undefined> {
  return lend(connection, pathFor(sandboxId)).then(
    lending => (remote.noteLent(sandboxId, lending.path), lending),
    () => undefined,
  );
}
/** Stops lending: the job is told nothing from now on, then the socket is closed and its file removed. */
export function stopLending(sandboxId: string, lending: Promise<Lending | undefined> | undefined): void {
  remote.noteLent(sandboxId, undefined);
  void lending?.then(held => held?.close()).catch(() => undefined);
}

/**
 * Attaches this server to a sandbox as the client that answers its relay (design 6.3): a tool call made by an agent
 * running in that sandbox comes up the held connection (`Connection.serve`) and is run here, as that caller. The
 * connection keeps its stream open, and reopens it on a drop, for as long as it serves.
 */
function attachRelay(site: remote.Site, box: { id: string; environment?: string }, projectDir = `/work/${site.slug}`): void {
  const environment = box.environment ?? remote.record(site)?.environment;
  if (relays.has(box.id) || !environment || selfOf() || !remote.isConnected() || remote.sandboxBackend() !== "raildev" || process.env.RAILWAY_MCP_RELAY === "0") return;
  const target = { sandboxId: box.id, environmentId: environment, projectDir };
  const connection = connectionTo(target);
  const serving = holdRelay(connection, () => disconnect(target), (tool, args) => callTool(tool, { ...args, cwd: site.root, instance: site.instance }, undefined, box.id));
  // Only requests down are lent; what the daemon sends up (/tool) stays this server's, through `serve`.
  relays.set(box.id, { serving, site, box: { id: box.id, environment }, projectDir, lending: lendRelay(box.id, connection) });
}
/** The relay this server holds to a sandbox, for a harness and for railway_down. */
export const relayOf = (sandboxId: string): Serving | undefined => relays.get(sandboxId)?.serving;
/** How many requests the stream lent for a sandbox has carried for borrowers (the fork job); undefined when nothing is lent for it. For a harness. */
export const lentCarried = async (sandboxId: string): Promise<number | undefined> => (await relays.get(sandboxId)?.lending)?.carried();
function detachRelay(sandboxId: string): void {
  stopLending(sandboxId, relays.get(sandboxId)?.lending);
  relays.get(sandboxId)?.serving.stop();
  relays.delete(sandboxId);
}
// The server ends: the sockets it lent are closed and their files removed (a path left behind is only stale: the job
// that finds a dead socket opens its own stream, and the next lending on that path removes it).
process.once("exit", () => {
  for (const [sandboxId, relay] of relays) stopLending(sandboxId, relay.lending);
});

/** Inside a sandbox: one request to the daemon beside this server, on its socket. A test hands in another. */
let askHere: AskDaemon | undefined;
export const setDaemonHere = (ask: AskDaemon | undefined): void => void (askHere = ask);
const daemonHere: AskDaemon = (route, body) => (askHere ? askHere(route, body) : requestServer(stateDirOf(DEFAULTS.cwd), route, body, randomBytes(8).toString("hex")));

/** The checkout as it is now: HEAD and the hash of every file git lists as changed. No process watches the tree. */
function checkoutBaseline(cwd: string): Baseline | undefined {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", timeout: 5000 });
  const status = spawnSync("git", ["status", "--porcelain", "-z", "--untracked-files=all"], { cwd, encoding: "utf8", timeout: 5000 });
  if (head.status !== 0 || status.status !== 0) return undefined;
  const dirty: Record<string, string> = {};
  for (const entry of status.stdout.split("\0").filter(Boolean)) {
    const path = entry.slice(3);
    try {
      dirty[path] = randomless(readFileSync(join(cwd, path)));
    } catch {
      dirty[path] = "deleted";
    }
  }
  return { head: head.stdout.trim(), dirty };
}
const randomless = (bytes: Buffer): string => `${bytes.length}:${bytes.subarray(0, 64).toString("hex")}:${bytes.subarray(-64).toString("hex")}`;
const baselines = new Map<string, Baseline | undefined>();

/** The local-change note for a result, when home is a sandbox and a project file changed on this machine since the session attached. */
function localNote(cwd: string): string {
  if (!baselines.has(cwd)) baselines.set(cwd, checkoutBaseline(cwd));
  return localChangeNote(baselines.get(cwd), checkoutBaseline(cwd));
}

/**
 * railway_check in workspace mode. The check never answers on stale code: with a daemon to ask it first passes the
 * barrier (`/wait`: the newest generation is applied, or its build failed, which is returned instead of an older
 * result), and its result names where it acted and the generation it proved. When home is a sandbox it carries the
 * local-change note. The probes themselves are the same check as before.
 */
/**
 * The files of the copy on this machine that the sandbox has moved past, per checkout: every file this server edited
 * in that checkout's sandbox, and (when a status asked the sandbox's git) every file changed there since the base.
 * Only files that exist on this machine are counted: a file that is not here cannot be read here.
 */
const behindHere = new Map<string, Set<string>>();
function noteBehind(root: string, paths: string[]): string[] {
  let behind = behindHere.get(root);
  if (!behind) behindHere.set(root, (behind = new Set()));
  const here = paths.filter(path => !path.startsWith("/") && !path.includes("..") && existsSync(join(root, path)));
  for (const path of here) behind.add(path);
  return here;
}
const behindOf = (root: string): string[] => [...(behindHere.get(root) ?? [])].sort();

/**
 * railway_check of a sandbox reached by name, put together: a page that fails leads (as on the other paths) and makes
 * the answer an error; pages asked for that could not be requested are said, never dropped; whether the daemon ran
 * the probes for this call or answered from its record is said last. Pure.
 */
export function namedCheckResult(given: { lead: string; body: string; pages: { text: string; failed: boolean }; structured: Record<string, unknown>; failed: boolean; askedPages: boolean; ranSaid: string; hadAddresses: boolean }): ToolResult {
  const noPages = !given.hadAddresses && given.askedPages ? (given.failed ? "The pages named were NOT requested: the check did not pass." : "The pages named were NOT requested: the platform lists no public address for this sandbox. Request them from inside it (railway_run where=\"workspace\" with curl) and read the answers.") : "";
  const body = [given.pages.failed ? given.pages.text : "", given.lead, given.body, given.pages.failed ? "" : given.pages.text, noPages, given.ranSaid].filter(Boolean).join("\n");
  return { ...text(body, given.structured), ...(given.failed || given.pages.failed ? { isError: true } : {}) };
}

/** A check that was not run because the generation it would have checked failed: the dev server's own failure, or the build's, with its last lines. Pure. */
export function notChecked(where: Where, failed: { generation: number; service?: string; lines?: string[] }): ToolResult {
  if (devFailure(failed)) return { content: [{ type: "text", text: [whereLine(where), `NOT CHECKED: ${maskUrlPasswords(devFailure(failed)!)}`, `So there is no running code for generation ${failed.generation} to check. This is the dev server failing, not the wiring:`, ...(failed.lines ?? []).slice(1).slice(-14).map(line => `  ${maskUrlPasswords(line)}`), "Fix it; the next check waits for it."].join("\n") }], isError: true };
  return { content: [{ type: "text", text: [whereLine(where), `NOT CHECKED: generation ${failed.generation} failed to build${failed.service ? ` (${failed.service})` : ""}, so there is no running code for it to check. This is the build failing, not the wiring:`, ...(failed.lines ?? []).slice(-14).map(line => `  ${maskUrlPasswords(line)}`), "Fix it; the next check waits for the new build."].join("\n") }], isError: true };
}

/** What a check led with: where it ran, and how that generation was made live when no build made it. Pure. */
export function checkLead(where: Where, generation: number, lastLive: LastLive | undefined): string {
  const live = liveSaid(lastLive, generation);
  return `${whereLine(where)} The check below ran on generation ${generation}${live ? `, which was made live with no build (${live})` : ""}.`;
}

/**
 * The sandboxes this server last saw end a check with nothing pending, and at which generation. Only of such a
 * sandbox are the pages asked WHILE its next check is in flight. Written when a check restarted the services on their
 * production images, and a page asked into that restart was counted by the sandbox's router as a failure nobody
 * caused. A check no longer restarts anything (it starts a production set beside the dev servers, src/beside.ts), so
 * the rule is now stricter than it must be; it is kept until asking early on every check is shown live. Forgotten at
 * any call that can change what runs (`callTool`), and old after `ON_PRODUCTION_MS`. It decides only whether to ask
 * early: whether an early answer STANDS is the daemon's word (`standingPages`).
 */
const onProduction = new Map<string, { generation: number; at: number }>();
export const ON_PRODUCTION_MS = 5 * 60_000;

/** The pages of this checkout's sandbox, asked now, beside a check that is being sent. Undefined when they are not to be asked early. */
function pagesInFlight(sandboxId: string, input: Record<string, unknown>): { began: number; elapsedMs: number; asked: Promise<PageResult[]> } | undefined {
  const known = onProduction.get(sandboxId);
  if (!known || Date.now() - known.at > ON_PRODUCTION_MS) return undefined;
  const began = Date.now();
  const asked = (async (): Promise<PageResult[]> => {
    const site = remote.siteFor(toOptions({ cwd: input.cwd as string | undefined, instance: input.instance as string | undefined }, DEFAULTS));
    const fork = typeof input.fork === "string" && input.fork.trim() ? input.fork.trim() : undefined;
    // Nothing is read in the sandbox for this: the addresses are on this checkout's record.
    const previews = (await remote.snapshot({ tool: "railway_check", site, ...(fork ? { fork } : {}), planOnly: true })).sandbox?.previews ?? [];
    return previews.length ? requestPages(pagesFor(previews, input.pages)) : [];
  })().catch(() => []);
  return { began, elapsedMs: 0, asked };
}

/**
 * One check asked of a sandbox's own daemon (`/run` with `check` and NO command): the only way a check becomes a
 * record. The daemon decides whether to run the probes: at a generation and commit it has already verified it answers
 * from its record (`fromRecord`, `verifiedAt`), unless `again` is sent, which is sent only when the caller asked for a
 * fresh run. A command in the same request would make it a run every time, so none is sent. `summary` is undefined
 * when the daemon gave no verdict (the build failed).
 *
 * It is the ONLY request a check makes of the daemon (docs/speed/loop.md, bring-up item 2): the request passes the
 * barrier itself, so no `/wait` goes before it (`where`, `buildFailed`, `lastLive` and `on`, the generation checked,
 * are this reply's); the reply carries the repository's facts with the check's standing (`git`), so no `/git` comes
 * after it; and, asked with `look`, what runs in the sandbox read after the verdict in the command sent, so no exec
 * comes after it either. A daemon from before this sends neither, and the caller asks for them as it did.
 */
export async function daemonCheck(channel: Channel, again = false, options: { look?: boolean } = {}): Promise<{ ran: { text: string; structured: Record<string, unknown>; isError?: boolean }; summary?: CheckSummary; text: string; said: string; seen?: RunReply["seen"]; where: Where; on: number; buildFailed?: RunReply["buildFailed"]; lastLive?: LastLive; look?: string; git?: Record<string, unknown>; unchangedMs?: number }> {
  // The barrier may wait out a build (15 minutes at most) before the check's own ten.
  const reply = (await channel.request("/run", { in: { workspace: true }, check: true, ...(again ? { again: true } : {}), ...(options.look ? { look: remote.LOOK_NAME } : {}), timeoutSec: 600 }, { timeoutMs: 15 * 60_000 + 630_000 })) as RunReply;
  const on = reply.changedTo ?? reply.ranOn ?? reply.where?.applied ?? 0;
  const carried = {
    where: reply.where,
    on,
    ...(reply.buildFailed ? { buildFailed: reply.buildFailed } : {}),
    ...(reply.lastLive ? { lastLive: reply.lastLive } : {}),
    // A look that did not run to its end says nothing: the caller asks the sandbox itself.
    ...(reply.look && !reply.look.error && typeof reply.look.output === "string" ? { look: reply.look.output } : {}),
    ...(reply.git ? { git: reply.git } : {}),
    ...(typeof reply.unchangedMs === "number" ? { unchangedMs: reply.unchangedMs } : {}),
  };
  // The check's own first step, when a service ran as a dev server: it is put on its production image. A promotion that
  // failed checked nothing: it is said in the daemon's sentence, never as a wiring failure.
  const unpromoted = promotionFailure(reply.promotion, reply.check);
  if (unpromoted) {
    const text = [whereLine(reply.where), maskUrlPasswords(unpromoted)].join("\n");
    return { ran: { text, structured: { where: reply.where, ran: false, promotion: reply.promotion }, isError: true }, text, said: "", ...carried };
  }
  const summary = reply.check;
  const said = summary ? [describePromotion(reply.promotion), checkRanSaid(summary, reply.where?.applied, again)].filter(Boolean).join("\n") : "";
  const said_ = summary ? [whereLine(reply.where), checkVerdict(summary), said].join("\n") : describeRun(reply);
  const notRun = Boolean(reply.buildFailed || reply.unknown || !summary);
  const structured = { where: reply.where, ...(summary ? { check: { passed: summary.passed, failed: summary.failed, ...(summary.failures?.length ? { failures: summary.failures } : {}), ran: summary.fromRecord ? "from-record" : "now", ...(summary.verifiedAt ? { verifiedAt: summary.verifiedAt } : {}) } } : { ran: false }), ...(reply.promotion ? { promotion: reply.promotion } : {}), ...(probeTiming(summary, reply.checkMs) ? { timing: probeTiming(summary, reply.checkMs) } : {}) };
  return { ran: { text: said_, structured, ...(notRun ? { isError: true } : {}) }, ...(summary ? { summary } : {}), text: said_, said, ...(reply.seen ? { seen: reply.seen } : {}), ...carried };
}

async function workspaceCheck(input: Record<string, unknown>): Promise<ToolResult> {
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : DEFAULTS.cwd;
  const channel = channelFor(input);
  let lead = "";
  // What the sandbox's router counted: as the daemon gave it before the check, replaced by what it gives WITH the check
  // (that one is read after a pass is recorded, so a route that failed before this very pass is already marked as history).
  let routerSaw = seenSaid(undefined);
  const remote_ = goesToSandbox(input);
  // A sandbox this checkout did not start has no record here to check from: its own daemon runs the check, on that generation.
  // The same from INSIDE the home (door A, S4): the daemon beside this server runs the check and records what passed
  // (generation, commit, tree), which is the one record railway_ship goes by from either door. Run the old way here
  // (in this server's own process) a passing check was on nobody's record, and ship refused four times.
  const insideHome = !named(input) && Boolean(selfOf()) && !(typeof input.fork === "string" && input.fork.trim());
  const direct = Boolean(channel) && (named(input) || insideHome);
  // This checkout's own sandbox: its daemon runs the check too, and the result is drawn here as a canvas.
  const own = Boolean(channel?.sandboxId) && remote_ && !direct;
  let checked: Awaited<ReturnType<typeof daemonCheck>> | undefined;
  let flight: ReturnType<typeof pagesInFlight>;
  if (channel && (direct || own)) {
    // ONE exchange with the daemon: it passes the barrier, runs the check, and its reply carries what was asked for
    // before and after it until now (`daemonCheck`). The pages go out beside it when that is safe (`pagesInFlight`).
    flight = own ? pagesInFlight(channel.sandboxId!, input) : undefined;
    checked = await daemonCheck(channel, input.fresh === true, { look: own });
    if (flight) flight.elapsedMs = Date.now() - flight.began;
    routerSaw = seenSaid(checked.seen);
    if (checked.buildFailed) return notChecked(checked.where, checked.buildFailed);
    lead = checkLead(checked.where, checked.on, checked.lastLive);
    if (direct) {
      const { ran, summary, said } = checked;
      // The verdict in the same words as every other path of the check ("Wiring: all N checks passed."); when the daemon gave no verdict, what it did say.
      const body = summary ? checkVerdict(summary) : ran.text;
      // The pages a person would open, as on every other path of the check. This directory has no record of the sandbox,
      // but the platform's listing names its public addresses (one per public service, by the service's key).
      const failed = Boolean(ran.isError || summary?.failed);
      const listed = handed || failed || insideHome ? [] : previewsOfDomains((await reach(input).catch(() => undefined))?.facts.domains);
      // A page belongs to the check only if its service is in the sandbox's slice: the sandbox's own state document says which were left out.
      const feed = listed.length ? await remote.feedOf({ domains: Object.fromEntries(listed.map(each => [each.name, each.url.replace(/^https:\/\//, "")])) } as Parameters<typeof remote.feedOf>[0]) : undefined;
      const inSlice = pagesInSlice(listed, feed);
      const previews = inSlice.previews;
      const askedPages = previews.length ? await requestSettled(pagesFor(previews, input.pages)) : [];
      // The same record as on the other path: a failed page is a failed check there too, when it is judged at all.
      recordPages(ran.structured, askedPages, "after the check", inSlice.known);
      const requested = previews.length ? describePages(askedPages, inSlice.known ? {} : { unjudged: "which services this sandbox runs could not be read from its state document, so a page that does not answer may belong to a service left out of its slice by design. Read railway_status for what runs there before calling it broken." }) : { text: "", failed: false };
      const recorded = insideHome && summary && !failed ? `This check is on this sandbox's own daemon's record (generation ${checked.on}, the commit and tree the repository is at now): railway_ship ships exactly that, from here or from the person's machine. Commit first if anything is uncommitted: only a commit can be shipped.` : "";
      const pages = { ...requested, text: [requested.text, notInSandboxLine(inSlice.out), recorded].filter(Boolean).join("\n") };
      return namedCheckResult({ lead, body, pages, structured: ran.structured, failed, askedPages: input.pages !== undefined, ranSaid: said, hadAddresses: previews.length > 0 });
    }
  } else if (channel) {
    // A local slice with a workspace beside it: the barrier is passed first, and the check is this server's own.
    const waited = (await channel.request("/wait", {}, { timeoutMs: 15 * 60_000 })) as { where: Where; buildFailed?: { generation: number; service?: string; lines?: string[] }; seen?: Parameters<typeof seenSaid>[0]; lastLive?: Parameters<typeof liveSaid>[0] };
    routerSaw = seenSaid(waited.seen);
    if (waited.buildFailed) return notChecked(waited.where, waited.buildFailed);
    const live = liveSaid(waited.lastLive, waited.where.applied);
    lead = `${whereLine(waited.where)} The check below ran on generation ${waited.where.applied}${live ? `, which was made live with no build (${live})` : ""}.`;
  }
  const { pages: _pages, ...checkInput } = input;
  // Against a sandbox the check is run by THAT SANDBOX'S DAEMON, whoever asks and from wherever: the authority for
  // "verified" must have run it, so nothing run by this server's own exec is ever a record (and no client tells the
  // daemon "this passed"). The per-probe view is drawn from what the daemon returns.
  let byDaemon: { results: CheckResult[]; said: string; look?: string } | undefined;
  // What the check's own first step took (the bench reads structuredContent.promotion.ms).
  let promotion: unknown;
  if (own && checked) {
    const ran = checked;
    if (!ran.summary) {
      onProduction.delete(channel!.sandboxId!);
      return { content: [{ type: "text", text: [lead, ran.text].filter(Boolean).join("\n") }], structuredContent: ran.ran.structured, isError: true };
    }
    promotion = ran.ran.structured.promotion;
    // A check that ended with nothing pending: the next one may ask its pages early.
    if (ran.where.generation === ran.where.applied) onProduction.set(channel!.sandboxId!, { generation: ran.on, at: Date.now() });
    else onProduction.delete(channel!.sandboxId!);
    byDaemon = { results: probesOf(ran.summary).map(row => ({ ...row, detail: maskUrlPasswords(row.detail), target: maskUrlPasswords(row.target) })) as CheckResult[], said: ran.said, ...(ran.look ? { look: ran.look } : {}) };
  }
  const answer = remote_ ? (byDaemon ? await sandboxCheck(checkInput as SliceInput, toOptions({ cwd: input.cwd as string | undefined, instance: input.instance as string | undefined }, DEFAULTS), byDaemon) : await toolCheck(checkInput as SliceInput)) : await serial(() => toolCheck(checkInput as SliceInput));
  if (promotion && answer.structuredContent) answer.structuredContent.promotion = promotion;
  // Where the check's time went in the daemon (the bench reads structuredContent.timing).
  if (checked?.ran.structured.timing && answer.structuredContent) answer.structuredContent.timing = checked.ran.structured.timing;
  const note = remote_ ? localNote(cwd) : "";
  // What a passing check proved is a commit and a tree, on the daemon's record. This machine keeps a COPY of that
  // record, read only when the sandbox cannot be asked (and said as that); it is never written from anything else.
  // The copy follows the LAST check (decision verified-is-the-last-check): a check that did not pass withdraws it.
  if (channel?.sandboxId && byDaemon) {
    // The daemon's record came with the check's reply; a daemon from before that is asked for it.
    const after = checked?.git ? changesGiven({ ...checked.git, where: checked.where }) : await changesOf(channel).catch(() => undefined);
    const copy = verifiedForShip(after, channel.sandboxId, undefined);
    if (copy) writeVerified(cwd, copy);
    else if (after) dropVerified(cwd, channel.sandboxId);
  }
  // The pages a person would open: each public service's root and the paths the caller named (mcp/pages.ts).
  const previews = remote_ && !answer.isError ? ((answer.structuredContent as { sandbox?: { previews?: Array<{ name: string; url: string }> } } | undefined)?.sandbox?.previews ?? []) : [];
  const wanted = previews.length ? pagesFor(previews, input.pages) : [];
  // Asked beside the check, they are the check's own only by the daemon's word (`standingPages`); otherwise they are asked now.
  const early = flight ? standingPages(await flight.asked, wanted, { generation: checked?.on, ...(checked?.unchangedMs === undefined ? {} : { unchangedMs: checked.unchangedMs }), elapsedMs: flight.elapsedMs, promoted: Boolean(promotion) }) : undefined;
  // After the check they are asked until what serves them has settled (requestSettled): a page that is slow while a
  // production set was just built and started is asked again, and is a failure only if it still fails.
  const asked = wanted.length ? (early ?? (await requestSettled(wanted))) : [];
  const pages = wanted.length ? describePages(asked) : { text: "", failed: false };
  if (wanted.length && answer.structuredContent) answer.structuredContent.pagesAsked = early ? "with the check" : "after the check";
  // One truth: a page that failed is a failed check in the structured result too (the count, the failures, the frame's rows), not only in the words.
  recordPages(answer.structuredContent, asked, early ? "with the check" : "after the check");
  if (answer.content[0] && (lead || note || pages.text || routerSaw.now || routerSaw.before)) {
    // A page that fails leads: it is the thing most likely to be missed under a passing check. What the router counted
    // before the last passing check is history: after the verdict, never before it.
    const body = [pages.failed ? pages.text : "", routerSaw.now, lead, answer.content[0].text, pages.failed ? "" : pages.text, routerSaw.before, note].filter(Boolean).join("\n");
    answer.content[0].text = body;
    if (answer.structuredContent) answer.structuredContent.summary = body;
  }
  return pages.failed ? { ...answer, isError: true } : answer;
}

// ---- ship (design 6.5; the git is mcp/ship.ts) ---------------------------------------------------------------------------

/**
 * What the last green check verified belongs with the sandbox: its daemon records it when it runs the check itself
 * (`/run` with `check`, as railway_check sandbox=<name> and railway_run check=true do) and `/git` returns it. This
 * machine's file is a copy of that record, written after a check, removed when the daemon answers that it has none
 * (its last check failed), and read only when the sandbox cannot be asked.
 */
const verifiedPath = (cwd: string, sandbox: string): string => join(stateDirOf(cwd), "mcp", `verified-${sandbox.slice(0, 8)}.json`);
function writeVerified(cwd: string, record: VerifiedRecord): void {
  try {
    mkdirSync(dirname(verifiedPath(cwd, record.sandbox)), { recursive: true });
    writeFileSync(verifiedPath(cwd, record.sandbox), `${JSON.stringify(record, null, 2)}\n`);
  } catch {
    // Ship then says no check is on record, which is true for it.
  }
}
function dropVerified(cwd: string, sandbox: string): void {
  try {
    rmSync(verifiedPath(cwd, sandbox), { force: true });
  } catch {
    // It is read only when the sandbox cannot be asked, and says so.
  }
}
function readVerified(cwd: string, sandbox: string): VerifiedRecord | undefined {
  try {
    const record = JSON.parse(readFileSync(verifiedPath(cwd, sandbox), "utf8")) as VerifiedRecord;
    return record.sandbox === sandbox ? record : undefined;
  } catch {
    return undefined;
  }
}

/** Why the verified record cannot be shipped as it is, or "" when it can: only a commit the check proved, still where the workspace is. Pure. */
export function notShippable(record: VerifiedRecord | undefined, now: ({ head: string; uncommitted: string[] } & CheckStanding) | undefined, who: string): string {
  // The daemon's own word on why there is none: its last check failed, or this is a copy and the pass was its source's.
  if (!record && lastCheckSaid(now, who)) return lastCheckSaid(now, who);
  if (!record) return `No passing railway_check is on record for ${who}, so there is no verified commit to ship. Run railway_check; when it passes, ship.`;
  if (record.uncommitted.length) return `The last passing check of ${who} proved a tree with ${record.uncommitted.length} uncommitted change${record.uncommitted.length === 1 ? "" : "s"} (${record.uncommitted.slice(0, 6).join(", ")}${record.uncommitted.length > 6 ? ", …" : ""}): that is not a commit, so it cannot be pushed as the verified commit. Commit in the sandbox (railway_run command="git add -A && git commit -m '<what changed>'"), railway_check again, then ship.`;
  if (now && (now.head !== record.commit || now.uncommitted.length)) return `The code in ${who} has moved since the check that passed (${record.commit.slice(0, 8)} was verified at ${record.at.slice(11, 19)} UTC; ${now.head !== record.commit ? `the branch is now at ${now.head.slice(0, 8)}` : `${now.uncommitted.length} file${now.uncommitted.length === 1 ? " has" : "s have"} changed since`}). What would ship is no longer what was verified: railway_check again, then ship.`;
  if (!record.base) return `${who} has no record of the commit it was started from, so the base of the verified commit is not known and a merge could not be predicted. Nothing was pushed.`;
  return "";
}

/**
 * Production's public addresses, as far as they can be known WITHOUT asking the platform (I11): the domains the Railway
 * file declares on its services, then the domains in the environment's record on this machine
 * (`.railway/local/environment.json`, kept by a start from an environment; only names and domains are taken from it).
 * Empty when neither says. Never throws.
 */
export function productionAddresses(site: Pick<remote.Site, "evaluated" | "stateDir">): Address[] {
  const found: Address[] = [];
  const health = new Map<string, string>();
  const add = (service: string, domain: string, from: string, root?: string | null) => {
    if (!/^[a-z0-9.-]+\.[a-z0-9-]+$/i.test(domain)) return;
    if (!found.some(each => each.url === `https://${domain}`)) found.push({ service, url: `https://${domain}`, from, ...(root ? { root } : {}), ...(health.get(service) ? { health: health.get(service)! } : {}) });
  };
  const roots = new Map<string, string>();
  try {
    for (const resource of site.evaluated.project.resources ?? []) if (resource.deploy?.healthcheckPath) health.set(resource.name, resource.deploy.healthcheckPath);
  } catch {
    // No health path is read: the address is given without one.
  }
  try {
    for (const resource of site.evaluated.project.resources ?? []) {
      if (resource.source?.rootDirectory) roots.set(resource.name, resource.source.rootDirectory);
      for (const domain of [...Object.keys(resource.networking?.serviceDomains ?? {}), ...Object.keys(resource.networking?.customDomains ?? {})]) add(resource.name, domain, "the Railway file", resource.source?.rootDirectory);
    }
  } catch {
    // The file says nothing this can read: the record below may.
  }
  try {
    const record = JSON.parse(readFileSync(join(site.stateDir, "environment.json"), "utf8")) as { services?: Array<{ name?: string; serviceDomains?: Array<{ domain?: string }>; customDomains?: Array<{ domain?: string }> }> };
    for (const service of record.services ?? []) for (const entry of [...(service.customDomains ?? []), ...(service.serviceDomains ?? [])]) if (entry?.domain) add(String(service.name ?? ""), entry.domain, "the environment's record on this machine", roots.get(String(service.name ?? "")));
  } catch {
    // No record: nothing was started from an environment here.
  }
  return found;
}

/**
 * Who confirms a merge, and what the result says of who did what. One rule for both doors: the person's approval of
 * the railway_ship call in their agent host is the confirmation, so the answer is always yes and nothing asks again.
 * `caller` is the sandbox the call was relayed from, when it was asked from inside one. Pure.
 */
export function shipConfirmation(caller: string | undefined): { confirm: () => Promise<boolean>; said: string; from?: string } {
  const confirm = async () => true;
  if (!caller) return { confirm, said: "" };
  return { confirm, from: caller, said: `Asked from inside sandbox ${caller.slice(0, 8)}: the verified commit came out of that sandbox by export, and every git step below (the push, and the merge when one was made) was done on the person's machine by the client attached there, with the person's own git. The person's approval of this railway_ship call in their agent host is the confirmation; nothing asked a second time.` };
}

const lookPath = (cwd: string): string => join(stateDirOf(cwd), "mcp", "production-addresses.json");
function keepLookAddresses(cwd: string, addresses: Address[]): void {
  const named = addresses.filter(each => /'s own lines$/.test(each.from));
  if (!named.length) return;
  try {
    mkdirSync(dirname(lookPath(cwd)), { recursive: true });
    writeFileSync(lookPath(cwd), `${JSON.stringify(named.map(({ service, url, from, health }) => ({ service, url, from, ...(health ? { health } : {}) })), null, 2)}\n`);
  } catch {
    // A later look then asks the Railway file's addresses only.
  }
}

/**
 * railway_ship look=true: the read-only look at production again, with nothing to ship. GET only, from this machine,
 * and only the addresses the remote's own lines named at the last ship or the Railway file declares (`mayLook`).
 * `kept` is what the last ship's remote named. Pure but for the requests `look` makes.
 */
export async function lookAgain(kept: Address[], fromFile: Address[], look: (addresses: Address[]) => Promise<Looked> = lookAt): Promise<ToolResult> {
  const addresses = [...kept, ...fromFile].filter(mayLook);
  if (!addresses.length) return text("Nothing was asked and nothing was shipped: no public address of production is known to this tool (none named by a remote's own lines at a ship from this checkout, none in the Railway file). Ask the person for production's address.", { looked: { rows: [] } });
  const looked = await look(addresses);
  const allOk = looked.rows.every(row => row.status !== undefined && row.status >= 200 && row.status < 400);
  return text(`Production, ${lookedSaid(looked)}.${allOk ? "" : " NOT every address answered with success: say which did not."} Nothing was shipped or changed: this was a look. Quote it as what the person's machine saw at that time; the addresses are the ones the remote's own lines named at the last ship and the Railway file's.`, { looked });
}

/**
 * Decision file-copy-never-merges: a ship that had to read this machine's copy of the verified record, because the
 * sandbox could not be asked, pushes the branch and names the pull request and does NOT merge, merge=true included:
 * the copy cannot know of a check that failed since, or of code that moved. What ship is asked to do then, and the
 * words. With the sandbox's own answer, what was asked stands. Pure.
 */
export function fileCopyShip(record: { fromFile?: true } | undefined, asked: { pr: boolean; merge: boolean }): { pr: boolean; merge: boolean; said: string } {
  if (!record?.fromFile) return { ...asked, said: "" };
  return { pr: asked.pr || asked.merge, merge: false, said: asked.merge ? "The sandbox could not be asked, so this rests on this machine's copy of its record: pushed, NOT merged (merge=true was asked and not done). Ask again when the sandbox answers, or merge the pull request yourself." : "The sandbox could not be asked, so this rests on this machine's copy of its record: pushed, not merged." };
}

async function toolShip(input: Record<string, unknown>): Promise<ToolResult> {
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : DEFAULTS.cwd;
  if (input.look === true) {
    let kept: Address[] = [];
    try {
      kept = JSON.parse(readFileSync(lookPath(cwd), "utf8")) as Address[];
    } catch {
      // No ship from this checkout named an address.
    }
    let declared: Address[] = [];
    try {
      declared = productionAddresses(remote.siteFor(toOptions({ cwd, instance: input.instance as string | undefined }, DEFAULTS)));
    } catch {
      // The Railway file could not be read here: the kept addresses are asked.
    }
    return lookAgain(Array.isArray(kept) ? kept : [], declared);
  }
  const reached = !handed && named(input) ? await reach(input) : undefined;
  const channel = reached?.channel ?? channelFor(input);
  if (!channel?.sandboxId) return { content: [{ type: "text", text: "railway_ship ships a sandbox's verified commit, and no sandbox is reachable for this call. Nothing was pushed or merged." }], isError: true };
  const who = `sandbox ${channel.sandboxId.slice(0, 8)}`;
  // One request: where the workspace is now, and what its daemon recorded if it ran the passing check itself.
  // The daemon's record first (every passing check is recorded there, whichever door asked it); this checkout's own file when the sandbox cannot be asked.
  const now = await changesOf(channel).catch(() => undefined);
  const record = verifiedForShip(now, channel.sandboxId, readVerified(cwd, channel.sandboxId));
  // The sandbox answered: this machine's copy follows its record (a failed check, or none, withdraws the copy too).
  if (now && !record) dropVerified(cwd, channel.sandboxId);
  const refusal = notShippable(record, now ? { head: now.head, uncommitted: now.uncommitted.map(entry => entry.path), ...(now.lastCheckFailed ? { lastCheckFailed: now.lastCheckFailed } : {}), ...(now.verifiedInSource ? { verifiedInSource: now.verifiedInSource } : {}) } : undefined, who);
  // Read from this machine's copy because the sandbox did not answer: said, whatever follows.
  const copySaid = fromFileSaid(record, `Sandbox ${channel.sandboxId.slice(0, 8)}`);
  if (refusal || !record) return { content: [{ type: "text", text: [copySaid, `${refusal} Nothing was pushed or merged.`].filter(Boolean).join("\n") }], isError: true };
  const site = remote.siteFor(toOptions({ cwd, instance: input.instance as string | undefined }, DEFAULTS));
  // The verified commit has to be in the person's repository before their git can push it: one export, by rlocal's own exporter.
  let owed = "";
  try {
    await remote.connect();
    const exported = await sandboxExport(loadForSandbox({ cwd: site.root, ...(site.instance ? { instance: site.instance } : {}) }), typeof input.fork === "string" && input.fork && input.fork !== "base" ? { box: input.fork } : {});
    if (!exported.complete) owed = exported.why ?? "the export did not complete";
  } catch (error) {
    owed = (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 300);
  }
  // One rule for both doors (decisions: ship-confirmation-one-rule): the person's approval of this tool call in their
  // agent host is the confirmation to merge. Asked from inside a sandbox, the call is relayed here and merges exactly
  // as one asked here does; the result says who did what.
  const confirmation = shipConfirmation(calls.getStore()?.caller);
  const byCopy = fileCopyShip(record, { pr: input.pr === true, merge: input.merge === true });
  // On what rows the verified check ran, from this checkout's record of the sandbox (decisions: data-line-says-when).
  const saved = remote.record(site);
  const forkLabel = typeof input.fork === "string" && input.fork.trim() && input.fork !== "base" ? input.fork.trim() : undefined;
  const ownSandbox = saved?.id === channel.sandboxId || (saved?.forks ?? []).some(each => each.id === channel.sandboxId);
  const provedOn = ownSandbox ? provedOnSaid(remote.forkedDataOf(site, saved, saved?.id === channel.sandboxId ? undefined : (forkLabel ?? (saved?.forks ?? []).find(each => each.id === channel.sandboxId)?.label))) : "";
  const shipped = await ship({
    repo: site.root,
    verified: { commit: record.commit, tree: record.tree, base: record.base },
    branch: typeof input.branch === "string" && input.branch.trim() ? input.branch.trim() : record.branch,
    ...(typeof input.remote === "string" && input.remote.trim() ? { remote: input.remote.trim() } : {}),
    ...(typeof input.into === "string" && input.into.trim() ? { into: input.into.trim() } : {}),
    pr: byCopy.pr,
    merge: byCopy.merge,
    confirm: confirmation.confirm,
    // Asked from inside a sandbox, the agent cannot request production (the network guard): this machine does, read-only.
    ...(confirmation.from ? { look: (addresses: Address[]) => lookAt(addresses) } : {}),
    gh: userGh,
    addresses: productionAddresses(site),
  });
  // The addresses a later look may ask: the ones the remote's own lines named at this ship, kept beside the Railway file's.
  keepLookAddresses(cwd, (shipped.structured.addresses as Address[] | undefined) ?? []);
  const exportNote = owed && shipped.isError ? `\n(The export that brings the sandbox's commits into this repository did not complete: ${maskUrlPasswords(owed)})` : "";
  // What a remote printed is its own text: an address with a password in it is masked like any other this server returns.
  const before = [copySaid, shipped.isError ? "" : byCopy.said, shipped.isError ? "" : confirmation.said, shipped.isError ? "" : provedOn].filter(Boolean).join("\n");
  return { ...text(`${before ? `${before}\n` : ""}${maskUrlPasswords(shipped.text)}${exportNote}`, { ...shipped.structured, ...(confirmation.from ? { askedFrom: confirmation.from, pushedBy: "the client on the person's machine" } : {}), ...(record.fromFile ? { verifiedFrom: "this machine's copy", ...(input.merge === true ? { merged: false, notMergedWhy: "the sandbox could not be asked" } : {}) } : {}), verified: { commit: record.commit, tree: record.tree, base: record.base, at: record.at, generation: record.generation } }), ...(shipped.isError ? { isError: true } : {}) };
}

// ---- open (design 6.1; what the tool does itself is mcp/open.ts) -----------------------------------------------------------

async function toolOpen(input: Record<string, unknown>): Promise<ToolResult> {
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : DEFAULTS.cwd;
  const reached = !handed && named(input) ? await reach(input) : undefined;
  const site = reached?.site ?? remote.siteFor(toOptions({ cwd, instance: input.instance as string | undefined }, DEFAULTS));
  const fork = typeof input.fork === "string" && input.fork.trim() && input.fork !== "base" ? input.fork.trim() : undefined;
  const box = reached ? execBox(reached) : remote.boxOf(site, fork);
  const environment = box?.environment ?? remote.record(site)?.environment;
  if (!box || !environment || remote.sandboxBackend() !== "raildev") return { content: [{ type: "text", text: "railway_open opens a sandbox, and there is none to open for this call (or this server's sandboxes are not on Railway's development environment, the only place a sandbox's SSH endpoint has been measured). Nothing was changed." }], isError: true };
  const started = Date.now();
  // A fork: one of this checkout's forks, or a sandbox the platform says was made from another.
  const isFork = reached ? Boolean((reached.facts as { sourceSandboxId?: string | null }).sourceSandboxId) : Boolean(remote.record(site)?.forks?.some(each => each.id === box.id));
  // Home, not a fork: a start from a template is a copy too; so is a resume that took the disk the platform held (the client's own line in the up job's log says which case it took).
  const home = !reached && !fork ? remote.record(site) : undefined;
  const upLog = home?.id === box.id ? remote.readJob(site)?.file.log : undefined;
  const copyKind = isFork ? ("fork" as const) : home?.id !== box.id ? undefined : upLog && /case 2 of 3/.test(resumeSaid(headOf(upLog))) ? ("resume" as const) : home?.template ? ("template" as const) : undefined;
  const target = { sandboxId: box.id, environmentId: environment, ...(box.name ? { name: box.name } : {}), projectDir: reached?.projectDir ?? `/work/${site.slug}`, ...(isFork ? { fork: true } : {}), ...(copyKind ? { copy: copyKind } : {}) };
  progress("reading where the work stands, for the hand-over note", 0, 3);
  await remote.connect();
  const channel = reached?.channel ?? channelFor(input);
  const changes = channel ? await changesOf(channel).catch(() => undefined) : undefined;
  const record = verifiedForShip(changes, box.id, readVerified(cwd, box.id));
  const note = handoverNote({
    sandbox: box.name ? `${box.name} (${box.id.slice(0, 8)})` : box.id.slice(0, 8),
    ...(typeof input.note === "string" ? { asked: input.note } : {}),
    ...(changes ? { changes: describeChanges(changes), running: `${whereLine(changes.where)} railway_status gives each service's state.` } : {}),
    ...(!record && lastCheckSaid(changes) ? { check: lastCheckSaid(changes) } : {}),
    ...(record ? { check: `railway_check passed at ${record.at.slice(0, 19).replace("T", " ")} UTC on generation ${record.generation}: commit ${record.commit.slice(0, 8)}${record.uncommitted.length ? ` with ${record.uncommitted.length} uncommitted change(s)` : ""}.` } : {}),
    from: "the person's machine",
    at: new Date().toISOString().slice(0, 19).replace("T", " ") + " UTC",
  });
  progress("preparing the sandbox: login shell, the tools for the agent inside, the hand-over note", 1, 3);
  // Safe to run twice (each step ends in the same state, see prepareScript): run again when the transport gave up.
  const ran = await remote.shellIn(site, box as Parameters<typeof remote.shellIn>[1], prepareScript(target, note), 300_000, { again: remote.SAFE_TWICE });
  const prepared = parsePrepared(ran.output);
  if (!prepared) return { content: [{ type: "text", text: `The sandbox could not be prepared: it did not answer the whole request (${maskUrlPasswords(ran.output.trim()).split("\n").slice(-2).join(" | ").slice(0, 300) || `exit ${ran.status}`}). Nothing is known to have changed in it; railway_open again is safe.` }], isError: true };
  // From here this server answers the relay for that sandbox: the agent that opens inside can reach forks and ship.
  attachRelay(site, box, target.projectDir);
  // The opener's half of the sandbox's lifetime. First the counted session: only a caller outside can start it, and
  // without it nothing inside holds the sandbox (decision long-think). Then the daemon is told of the host's server when one is running.
  progress("making sure the sandbox's counted session is running", 2, 3);
  let carried: Carried | undefined;
  const session = await ensureSession({
    state: async () => {
      if (!channel) throw new Error("no daemon to ask");
      const state = (await channel.request("/state", {})) as { carried?: Carried } | null;
      carried = state?.carried;
      return state;
    },
    start: () => startSession({ sandboxId: box.id, environmentId: environment, projectDir: target.projectDir }, { force: true }),
  });
  const registered = await registerHost(prepared, channel ? (route, body) => channel.request(route, body) : undefined);
  // What the daemon says of this sandbox as a home, asked AFTER the host is registered (its size is judged only then):
  // a turn nobody is carrying out, a machine under the floor. Both lead the result.
  const asHome: HomeState = channel ? homeStateOf(await within(channel.request("/state", {}, { timeoutMs: 8000 }).catch(() => undefined), 9000, undefined)) : {};
  progress("prepared", 3, 3);
  return text(describeOpen(target, prepared, { ms: Date.now() - started }, registered, session, carried, asHome), { session: session as unknown as Record<string, unknown>, sandbox: { id: box.id, ...(box.name ? { name: box.name } : {}) }, prepared: prepared as unknown as Record<string, unknown>, ssh: { user: `sbx:${environment}:${box.id}`, host: "ssh.railway-develop.com", port: 2222 }, folder: target.projectDir, relay: relays.has(box.id) ? "serving" : "not attached" });
}

/** Inside a sandbox: the hand-over note left by whoever opened it, shown once per server (design 6.1). */
let handoverShown = false;
function handover(): string {
  if (handoverShown || !existsSync(HANDOVER_PATH)) return "";
  handoverShown = true;
  try {
    return readFileSync(HANDOVER_PATH, "utf8").trimEnd();
  } catch {
    return "";
  }
}

async function toolWorkspace(name: string, input: Record<string, unknown>): Promise<ToolResult> {
  if (name === "railway_check") return workspaceCheck(input);
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : DEFAULTS.cwd;
  if (!baselines.has(cwd)) baselines.set(cwd, checkoutBaseline(cwd));
  if (name === "railway_ship") return toolShip(input);
  if (name === "railway_open") return toolOpen(input);
  // A named sandbox is looked up once per call; what is remembered of its files is kept under its id, however it was named.
  const reached = !handed && named(input) ? await reach(input) : undefined;
  const channel = reached?.channel ?? channelFor(input);
  if (!channel) return { content: [{ type: "text", text: NO_CHANNEL }], isError: true };
  const keyed = channel.sandboxId ? { ...input, sandbox: channel.sandboxId, fork: undefined } : input;
  const answer = name === "railway_run" ? await runTool(keyed, channel, seenNow(), output => maskUrlPasswords(tailOf(output)), () => addressesFor(cwd, input)) : await fileTool(name, keyed, channel, seenNow());
  // The agent runs in the sandbox this acted on: what it is told to fix, it fixes with its own file tools.
  const self = selfOf();
  if (askedFromInside(channel.sandboxId ?? "", calls.getStore()?.caller, self?.id) || (self && calls.getStore()?.caller === undefined && !reached && !input.fork && !input.sandbox)) answer.text = forInsideHome(answer.text);
  // The note is about a checkout that is not the workspace: on the local target the checkout IS the workspace.
  const note = name === "railway_run" && (input.sandbox || input.fork || goesToSandbox(input)) ? localNote(cwd) : "";
  // An edit made in this checkout's own home sandbox, by a thread on this machine: the copies here of those files are now old, and the result says which.
  let behind = "";
  const edited = !answer.isError && (answer.structured as { ok?: boolean } | undefined)?.ok !== false && (name === "railway_edit" || name === "railway_write" || (name === "railway_run" && input.edits !== undefined)) ? pathsOf(input) : [];
  if (edited.length && !selfOf() && calls.getStore()?.caller === undefined && !reached && !input.fork && goesToSandbox(input)) {
    try {
      const root = projectRoot(cwd);
      behind = behindAfterEdit(noteBehind(root, edited), behindOf(root), (answer.structured as { where?: { branch?: string } } | undefined)?.where?.branch || undefined);
    } catch {
      // No project here: nothing on this machine to be behind.
    }
  }
  // The local target with a project read from a linked environment: an edit under the code of a service that runs its deployed image is saved and does NOT run. Said here, with the call that makes it run.
  let unrun = "";
  if (edited.length && !reached && !input.fork && !input.sandbox && !selfOf() && !goesToSandbox(input)) {
    try {
      const options = toOptions({ cwd, instance: input.instance as string | undefined }, DEFAULTS);
      const only = storedSlice(options.cwd)?.only;
      // Only a project with NO Railway file is read from a linked environment; with a file, nothing more is read for an edit.
      let described = true;
      try {
        findConfigFile(options.cwd);
      } catch {
        described = false;
      }
      if (!described) unrun = imageRunNote(edited, imageRunsOf(await loadFor(options)), { target: "local", ...(only?.length ? { only } : {}) });
    } catch {
      // What runs here could not be read: nothing is claimed about it.
    }
  }
  return { ...text([answer.text, unrun, behind, note, answer.last].filter(Boolean).join("\n"), answer.structured), ...(answer.isError ? { isError: true } : {}) };
}

const HANDLERS: Record<string, (input: any) => Promise<ToolResult>> = {
  railway_plan: toolPlan,
  railway_up: toolUp,
  railway_status: toolStatus,
  railway_check: toolCheck,
  railway_show: toolShow,
  railway_fork: toolFork,
  railway_sweep: toolSweep,
  railway_save: toolSave,
  railway_logs: toolLogs,
  railway_run: toolRun,
  railway_env: toolEnv,
  railway_down: toolDown,
};

// One call at a time: they share state.json and the Docker project.
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work);
  queue = next.catch(() => {});
  return next;
}

/**
 * What the trace records of a call that returned: what the RESULT was, not what the tool is. `isError` is the
 * result's own (it was written as false for every result that did not throw: a check that failed on a page was
 * traced as no error while its words began with one). `framed` says the tool is one that draws a frame AND this
 * result carries the picture to draw; a host may still show an error result as text only, which is why `isError`
 * stands beside it. `checks` is the result's own tally, failed pages included; `pages` how many were asked and failed. Pure.
 */
export function traceOf(name: string, input: unknown, ms: number, output: ToolResult): Record<string, unknown> {
  const canvas = output.structuredContent as (Partial<Canvas> & { pages?: { requested?: number; failed?: number; asked?: string }; check?: { passed?: number; failed?: number } }) | undefined;
  const tally = canvas?.checks ? { passed: canvas.checks.passed, failed: canvas.checks.failed } : canvas?.check && typeof canvas.check.failed === "number" ? { passed: canvas.check.passed, failed: canvas.check.failed } : undefined;
  return { tool: name, arguments: input, ms, isError: output.isError === true, framed: framed(name) && canvas?.view === "railway-canvas" && Array.isArray(canvas.nodes), mode: canvas?.mode, phase: canvas?.phase, job: canvas?.job?.state, checks: tally, ...(canvas?.pages ? { pages: { requested: canvas.pages.requested, failed: canvas.pages.failed, asked: canvas.pages.asked } } : {}), states: canvas?.nodes ? Object.fromEntries(canvas.nodes.map(node => [node.name, node.state])) : undefined, ...(canvas?.forkTree ? { forks: (canvas.forkTree.forks ?? []).length } : {}), chars: JSON.stringify(output.structuredContent ?? output.content).length };
}

function trace(entry: Record<string, unknown>): void {
  if (!process.env.RAILWAY_MCP_TRACE) return;
  try {
    appendFileSync(process.env.RAILWAY_MCP_TRACE, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  } catch {
    // Tracing never breaks a call.
  }
}

// The skill is delivered by a pointer the agent may skip. The first result an
// agent gets in a session that has not read it says so, once: the method
// decides what a good result is, and it is one resource read away.
let skillRead = process.env.RAILWAY_MCP_SKILL === "0";
let reminded = false;
function remindOfSkill(name: string, args: Record<string, unknown>, output: ToolResult): ToolResult {
  if (skillRead || reminded || args.view === true || output.isError) return output;
  reminded = true;
  const note = "Before you go on: this server's working method is in the MCP resource skill://railway/SKILL.md, which this session has not read. Read it now with your MCP resource reader (ReadMcpResourceTool, this server, that URI; it is not a Skill-tool skill), then continue.";
  const first = output.content[0];
  return { ...output, content: first ? [{ type: "text", text: `${first.text}\n${note}` }, ...output.content.slice(1)] : output.content, ...(output.structuredContent ? { structuredContent: { ...output.structuredContent, summary: `${String(output.structuredContent.summary ?? "")}\n${note}`, read_first: "skill://railway/SKILL.md" } } : {}) };
}

const CONCURRENT_IN_SANDBOX = new Set(["railway_run", "railway_logs", "railway_check", "railway_env", "railway_show", "railway_plan"]);
function goesToSandbox(args: Record<string, unknown>): boolean {
  try {
    return targetOf(args as SliceInput, toOptions({ cwd: args.cwd as string | undefined, instance: args.instance as string | undefined }, DEFAULTS)) === "sandbox";
  } catch {
    return false;
  }
}

const HOME_FOLLOWS = new Set(["railway_status", "railway_check", "railway_run", "railway_logs", "railway_env", "railway_show", "railway_save", "railway_up", "railway_read", "railway_search", "railway_list", "railway_edit", "railway_write"]);
/** The fork that is home for this project copy, if a keep made one so and it still exists. */
function homeFork(args: Record<string, unknown>): string | undefined {
  try {
    const options = toOptions({ cwd: args.cwd as string | undefined, instance: args.instance as string | undefined }, DEFAULTS);
    const stateDir = stateDirOf(options.cwd);
    const target = remote.readTarget(stateDir, options.instance);
    if (target?.target !== "sandbox" || !target.home || (args.target !== undefined && args.target !== "sandbox")) return undefined;
    return remote.hasFork(stateDir, target.home) ? target.home : undefined;
  } catch {
    return undefined;
  }
}

/** What the call in progress may use to say how far it is (MCP progress notifications, when the host asked for them). */
const calls = new AsyncLocalStorage<{ progress?: (message: string, done?: number, total?: number) => void; caller?: string }>();
const progress = (message: string, done?: number, total?: number): void => calls.getStore()?.progress?.(message, done, total);

/**
 * `caller` is set when the call was relayed from inside a sandbox (that sandbox's id): it is run here exactly as a
 * call made here would be, as another caller.
 */
/** The tools whose result may come back while a generation is building: each then ENDS with which generation the addresses still answer. */
const BUILD_SAID = new Set(["railway_up", "railway_status", "railway_edit", "railway_write", "railway_run"]);
/** How long a waiting railway_status waits for a generation that is building, after its own wait has ended. */
const BUILD_WAIT_MS = 300_000;

/** A result with the building line last (text and summary alike), or as it was. Pure. */
/**
 * A status result whose word on the last edit made live is replaced by a newer one (read after the status waited): the
 * sentence in the text and `structuredContent.lastLive`. Unchanged when there is no newer record. Pure.
 */
export function withFreshLastLive(output: ToolResult, fresh: LastLive | undefined): ToolResult {
  const had = (output.structuredContent as { lastLive?: LastLive } | undefined)?.lastLive;
  if (!fresh || !output.content[0] || (had?.generation ?? -1) >= (fresh.generation ?? -1)) return output;
  const before = lastLiveLine(had);
  const now = lastLiveLine(fresh);
  const text = output.content[0].text;
  const body = before && text.includes(before) ? text.replace(before, now) : now ? `${text}\n${now}` : text;
  return { ...output, content: [{ type: "text", text: body }, ...output.content.slice(1)], ...(output.structuredContent ? { structuredContent: { ...output.structuredContent, lastLive: fresh } } : {}) };
}

export function withBuildingLine(output: ToolResult, line: string): ToolResult {
  if (!line || !output.content[0] || output.content[0].text.includes(line)) return output;
  const body = `${output.content[0].text}\n${line}`;
  return { ...output, content: [{ type: "text", text: body }, ...output.content.slice(1)], ...(output.structuredContent ? { structuredContent: { ...output.structuredContent, summary: body } } : {}) };
}

/**
 * Seen in a real thread (door B, S3 run 2): edit, up and status came back while generation 4 was building, status said
 * READY of the generation before, and the agent asked the public address with its own curl and read the old code.
 * Nothing can stop a curl; so every such result ends with the fact. An edit, a write and a run carry where the
 * workspace is; a start and a status ask its daemon (one request), and a status that waits waits for the build too.
 */
/** The most the building line's own question may add to a result that is already written. */
export const BUILD_ASK_MS = 3000;

export async function sayBuilding(name: string, args: Record<string, unknown>, output: ToolResult): Promise<ToolResult> {
  let where = (output.structuredContent as { where?: Where } | undefined)?.where;
  const asksDaemon = name === "railway_up" || name === "railway_status";
  if (!where && !asksDaemon) return output;
  // An edit that answered for its own generation (live, not confirmed, or its dev server's failure) has said where it stands: nothing is building.
  const own = (output.structuredContent as { edit?: unknown } | undefined)?.edit;
  if (own === "live" || own === "unconfirmed" || own === "failed") return output;
  // A status that found nothing running (no canvas, or a stopped one) has no generation building: no daemon is asked, and none is waited for.
  const phase = (output.structuredContent as { phase?: unknown } | undefined)?.phase;
  if (name === "railway_status" && !where && (phase === undefined || phase === "stopped")) return output;
  // An edit, a write and a run stay one request each: their own reply says where the workspace is, and just after an
  // edit every service is still on the generation before, which is what the general line says.
  if (where) return withBuildingLine(output, buildingLine(where));
  const channel = channelFor(args);
  if (!channel) return withBuildingLine(output, buildingLine(where));
  // One request: where the workspace is, and which generation each routed service's replicas run now (`services`, when the daemon says).
  type Said = { where?: Where; services?: Record<string, number>; lastLive?: unknown };
  // Bounded here too, whatever the channel does with its own bound: the answer is already written, and this only adds a line to it.
  const ask = async (): Promise<Said> => ((await within(channel.request("/state", {}, { timeoutMs: BUILD_ASK_MS }).catch(() => undefined), BUILD_ASK_MS + 500, undefined)) as Said | undefined) ?? {};
  // A status that has just read the daemon's state for its own answer does not ask it a second time.
  const just = name === "railway_status" && channel.sandboxId ? stateKept.get(channel.sandboxId) : undefined;
  let state = just && Date.now() - just.at < STATE_KEPT_MS ? (just.state as Said) : await ask();
  // An edit's own reply is the newer fact about where; the daemon's answer is used when it is at least as new.
  if (!where || (state.where && state.where.generation >= where.generation)) where = state.where ?? where;
  if (name === "railway_status" && args.wait_seconds !== 0 && buildingLine(where)) {
    const bound = Math.min(typeof args.wait_seconds === "number" && args.wait_seconds > 0 ? args.wait_seconds * 1000 : BUILD_WAIT_MS, BUILD_WAIT_MS);
    const building = where!.generation;
    progress(`generation ${building} is building: waiting for it`, 0, 1);
    await channel.request("/wait", {}, { timeoutMs: bound }).catch(() => undefined);
    state = await ask();
    where = state.where ?? where;
    // What the result says of the last edit made live was read BEFORE this wait: during a sync the daemon still gives the
    // one before (or none), and all of it moves together when the sync ends. The answer read after the wait replaces it.
    output = withFreshLastLive(output, devOf(state).lastLive);
    if (!buildingLine(where) && (where?.applied ?? 0) >= building) return withBuildingLine(output, `Generation ${building} is live now (this call waited for it): the addresses answer it.`);
  }
  return withBuildingLine(output, buildingLine(where, state.services));
}

export async function callTool(name: string, input: unknown, notify?: (message: string, done?: number, total?: number) => void, caller?: string): Promise<ToolResult> {
  // Any call but a check or a status can change what runs in a sandbox: what this server knew of it is forgotten (`onProduction`).
  if (name !== "railway_check" && name !== "railway_status") onProduction.clear();
  // Inside a sandbox (design 6.3): home stays here; a fork, another sandbox and the client's own work go to the attached client.
  const self = caller === undefined ? selfOf() : undefined;
  if (self) {
    const args: Record<string, unknown> = input && typeof input === "object" ? { ...(input as Record<string, unknown>) } : {};
    const known = name in HANDLERS || WORKSPACE_TOOLS.some(tool => tool.name === name);
    // Status is how an agent waits for forks and a sweep, which only the client can see: with one attached it answers; without, home answers and says so.
    const status = name === "railway_status" && args.view !== true && (await clientAttached(daemonHere));
    if (known && (status || travels(name, args, self))) {
      const started = Date.now();
      const { cwd: _here, ...sent } = args;
      const result = await sendUp({ tool: name, arguments: sent }, daemonHere);
      trace({ tool: name, arguments: input, ms: Date.now() - started, relayed: true, isError: result.isError === true });
      if (!(status && result.isError && result.content[0]?.text.includes(NO_CLIENT))) {
        const note = name === "railway_status" && !result.isError ? handover() : "";
        return note && result.content[0] ? { ...result, content: [{ type: "text", text: `${result.content[0].text}\n${note}` }, ...result.content.slice(1)] } : result;
      }
    }
    input = atHome(args);
  }
  // `sandbox=` on the tools that are not the six: this checkout's base or fork by its name, or (logs, variables, show) any sandbox.
  if (!handed && (READS_ANY.has(name) || ACTS_ON_OWN.has(name)) && input && typeof input === "object" && named(input as Record<string, unknown>)) {
    const args = input as Record<string, unknown>;
    try {
      const reached = await reach({ ...args, fork: undefined });
      const mapped = namedArguments(name, args, reached.facts, aimOf(reached.facts, remote.record(reached.site)));
      if ("refusal" in mapped) return { content: [{ type: "text", text: mapped.refusal }], isError: true };
      if ("other" in mapped) return await calls.run({ ...(caller ? { caller } : {}) }, () => otherSandbox(name, args, reached));
      input = mapped.args;
    } catch (error) {
      return { content: [{ type: "text", text: failureWords(name, input, error) }], isError: true };
    }
  }
  // Which place a railway_run is for is asked of the records, and that can be a question back to the agent (both a
  // local slice and a sandbox, and nothing chooses): it is a tool result like any other refusal, never an exception.
  let workspace: boolean;
  try {
    workspace = Boolean(WORKSPACE_TOOLS.some(tool => tool.name === name) || name === "railway_check" || (name === "railway_run" && input && typeof input === "object" && channelFor(input as Record<string, unknown>) !== undefined));
  } catch (error) {
    const message = otherCopyWords(failureWords(name, input, error));
    trace({ tool: name, arguments: input, ms: 0, isError: true, error: message.slice(0, 300) });
    return { content: [{ type: "text", text: message }], isError: true };
  }
  const handler = workspace ? (args: Record<string, unknown>) => toolWorkspace(name, args) : HANDLERS[name];
  if (!handler) return { content: [{ type: "text", text: `Unknown tool ${name}.` }], isError: true };
  const started = Date.now();
  try {
    const args: Record<string, unknown> = input && typeof input === "object" ? { ...(input as Record<string, unknown>) } : {};
    // `view` and `forks` are how an on-screen view asks for its own data, and a view never waits. An agent that sets them
    // (it has, despite the schema's "leave it out") still means "tell me the status": it gets the text, and the wait.
    // Workspace mode, after a keep: home is the kept fork, and a call that names no fork acts there. fork="base" is the base.
    if (HOME_FOLLOWS.has(name) && args.destroy !== true && args.keep === undefined && args.template === undefined) {
      const home = args.fork === undefined ? homeFork(args) : undefined;
      if (home) args.fork = home;
      else if (args.fork === "base") delete args.fork;
    }
    if (name === "railway_status" && args.wait_seconds !== 0) {
      delete args.view;
      delete args.forks;
    }
    // Status waits; it takes the queue itself, one look at a time. A sweep runs for as long as its slowest candidate and
    // only reads this machine's records, so the views go on refreshing beside it.
    // In a sandbox only the calls that start, stop or record something take the queue: a command, the logs, a check
    // and the variables each go to the sandbox in their own exec and wait for nobody (three railway_run fork=… at once
    // take the time of one). On this machine every call shares state.json and the Docker project, so all queue.
    const alone = workspace || name === "railway_status" || name === "railway_sweep" || (CONCURRENT_IN_SANDBOX.has(name) && goesToSandbox(args));
    let output = await calls.run({ ...(notify ? { progress: notify } : {}), ...(caller ? { caller } : {}) }, () => (alone ? handler(args) : serial(() => handler(args))));
    output = remindOfSkill(name, args as Record<string, unknown>, output);
    if (BUILD_SAID.has(name) && !output.isError && args.view !== true) output = await sayBuilding(name, args, output).catch(() => output);
    trace(traceOf(name, input, Date.now() - started, output));
    return output;
  } catch (error) {
    // Said for the directory that asked: another directory's slice of the same name is never this caller's to stop.
    // The sandbox did not answer an exec: do its addresses answer? If neither does, that is one fact, and it is said as one.
    const silent = error instanceof remote.Unreachable ? await sandboxSilence(error).catch(() => "") : "";
    // A fault in this tool's own code is never answered as a bare exception: what was being done, whose fault, then the message.
    const message = silent || otherCopyWords(failureWords(name, input, error));
    trace({ tool: name, arguments: input, ms: Date.now() - started, isError: true, error: message.slice(0, 300) });
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

export function createServer(): Server {
  const server = new Server({ name: "railway-dev", title: "Railway", version: "0.2.0" }, { capabilities: { tools: {}, resources: {} }, instructions: WORDS().instructions });
  // In workspace mode the six tools are listed, and railway_run gains where, edits, check, once, rerun and name.
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...TOOLS.map(tool => (tool.name === "railway_run" ? { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, ...RUN_PROPERTIES, sandbox: workspaceTarget.sandbox }, required: [] } } : tool.name === "railway_status" || tool.name === "railway_check" ? { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, sandbox: workspaceTarget.sandbox, ...(tool.name === "railway_check" ? { pages: { type: "array", items: { type: "string" }, description: 'The pages a person would open to see your change, as paths: ["/u/ada"], or ["web:/u/ada"] to name the service. Each is requested as a browser would, with every public service\'s root; a page that answers 5xx fails the check even when the wiring passes. Verify the page, not only the API behind it.' } } : {}) } } } : READS_ANY.has(tool.name) || ACTS_ON_OWN.has(tool.name) ? { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, sandbox: { type: "string", description: READS_ANY.has(tool.name) ? workspaceTarget.sandbox.description : "Your sandbox or one of its forks, by its name or id instead of a fork label. A sandbox that was not started from this directory is refused, with how to point this directory at it." } } } } : tool.name === "railway_up" ? { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, resume: { type: "string", description: 'Sandbox only: carry on in a sandbox by its name or id instead of starting a new one. Still running: this directory points at it. Gone: a new sandbox from the disk the platform captured, on a fresh fork of the data. Only its exported branches left: a new sandbox seeded from them. railway_status lists what there is.' } } } } : tool)), ...WORKSPACE_TOOLS] }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const token = request.params._meta?.progressToken;
    const notify = token === undefined ? undefined : (message: string, done = 0, total?: number) => void extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: done, ...(total === undefined ? {} : { total }), message } }).catch(() => {});
    return callTool(request.params.name, request.params.arguments, notify);
  });
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ uri: RESOURCE_URI, name: "Railway views: plan, bring-up, verification, architecture, forks", mimeType: RESOURCE_MIME_TYPE }] }));
  server.setRequestHandler(ReadResourceRequestSchema, async request => {
    if (request.params.uri !== RESOURCE_URI) throw new Error(`unknown resource ${request.params.uri}`);
    return { contents: [{ uri: RESOURCE_URI, mimeType: RESOURCE_MIME_TYPE, text: appDocument(), _meta: { ui: { prefersBorder: false } } }] };
  });
  // The skill travels with the server: a pointer in the instructions and the
  // files as skill:// resources (and the MCP skills extension, for hosts that
  // ask for it). RAILWAY_MCP_SKILL=0 leaves it out, for a control run.
  if (process.env.RAILWAY_MCP_SKILL !== "0") registerSkills(server, { dir: join(HERE, "skill"), ...(selfOf() ? { rewrite: insideRewrite } : {}) });
  // Which resources a host or agent read, for the harness: the skill counts only if it was asked for.
  const internals = server as unknown as { _requestHandlers: Map<string, (request: any, extra: any) => Promise<any>> };
  const read = internals._requestHandlers.get("resources/read");
  if (read) {
    internals._requestHandlers.set("resources/read", async (request, extra) => {
      trace({ resource: request.params?.uri });
      if (String(request.params?.uri ?? "").startsWith("skill://")) skillRead = true;
      return read(request, extra);
    });
  }
  return server;
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === import.meta.filename) {
  // No IaC file and a link to raildev: start minting the token now, so the first railway_plan does not wait for it.
  warmToken(DEFAULTS.cwd);
  // A server aimed at sandboxes: connect now (the token takes about 13 s to mint, once), not on the first call.
  if (process.env.RLOCAL_SANDBOX_TARGET === "raildev") remote.warm();
  await createServer().connect(new StdioServerTransport());
}
