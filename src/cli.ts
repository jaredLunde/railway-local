import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, watch as fsWatch, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import type { FSWatcher } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { hostTender } from "./hosts.ts";
import { affectsStack, classifyPaths } from "./sync.ts";
import { ALIVE_FILE, aliveCarried, aliveFileText, aliveRunning, aliveSession, lingerMs, readAlive, seedIdleMinutes, serveRole, serveTitle } from "./alive.ts";
import type { AliveAnswer } from "./alive.ts";
import { DAEMON_LOCK_FILE, EXIT_MARK, PER_APPLY_ENV, SERVER_FILE, dropDaemonLock, readDaemonLock, readServer, recordStale, requestServer, serverStateDir, socketPath, startDecision, takeDaemonLock, upOnLock, lockLine, waitForServer } from "./apply-client.ts";
import { WorkspaceCore, answerHttp, dataFromDisk, lockOnDisk, processTable, savedAs, startRecord, storeHolds, watchSyncCalls } from "./workspace-server.ts";
import { captureManifestFile, installTeardownPrepare, readTeardown, runTakeShell, savedManifestFile, takeChecked, takeWritten } from "./teardown.ts";
import type { LockSeen, ServerRecord } from "./apply-client.ts";
import { SMALL_MACHINE_MB, paceMs, sizeRecord, buildFitWarning, buildService, homeFitWarning, ensureRailpack, machineFacts, machineLine, pruneImagesAsync, reuseBuild, tail, ensureImageFacts, imageFacts, builtImage, recordedImage, imageOfTree } from "./build.ts";
import { applyMode, besideCheckOn, besideDeps, besideDown, besideSaid, besideUp, endConsumers, joinStores } from "./beside.ts";
import type { BesideUp } from "./beside.ts";
import { annotateDev, classifyEdit, devTrialVerdict, ensureLaunchHere, productionQuiet, makeKeptMountPoints, modeRows, modesApplied, modesOf, readDevState, readsAsBroken, recordRejected, reloadWatched, syncEdit, takenByItself, updateDevState } from "./dev-mode.ts";
import type { ModeSaid, SyncDeps } from "./dev-mode.ts";
import { ensureDockerPlugins } from "./bootstrap.ts";
import { check, parseGroups, checkRows } from "./check.ts";
import type { CheckResult } from "./check.ts";
import type { BesideRendered } from "./compose.ts";
import { GENERATION_DIR, HOLD_PORT_FILE, ROUTER_MARK, routerFileId, besideProject, renderBeside, containerName, appliedModes, parseRouterLog, PROBE_FIRST_MS, listAgain, nextProbeDelay, predeploysHeld, probeTest, render, untrusted, routerLogName, serviceGenerationFile, settledKeys } from "./compose.ts";
import { classify, diffApplied, redeploys } from "./diff.ts";
import { ContainerEvents, RestartSupervisor, WaveRetries, containerAddresses, containerLogs, containersAsync, docker, linesSince, dockerAvailable, addressesByName, OutputWatch, runningFor, execOk, followLogs, freezeWorkload, healthBack, healthBehind, ownCheckPasses, restartCountAsync, sealKindOf, thawWorkload, workloadChangedSince, workloadIds } from "./docker.ts";
import type { Container } from "./docker.ts";
import { reportDeployed } from "./images.ts";
import { ensureGuard, guardAtStart, guardGate, readGuard, resolveAttached } from "./isolation.ts";
import { DIRECT_GIVE_UP_MS, directProbe, failingSince } from "./probe.ts";
import type { ProbeAnswer } from "./probe.ts";
import { linkCommand, unlinkCommand } from "./link.ts";
import { DaemonPlan, handOver, planOptions, readAppliedPlan, writeAppliedPlan } from "./applied-plan.ts";
import { SNAPSHOT_FILE, load } from "./load.ts";
import type { Loaded, Options } from "./load.ts";
import { CRON_KEY, ROUTER_KEY, STORAGE_KEY, deadReferences } from "./plan.ts";
import type { ImageFacts, LocalPlan, LocalService } from "./plan.ts";
import { mark } from "./timing.ts";
import { DOCKER_VOLUMES, loadForSandbox, parseRunArgs, readRecord, sandboxDestroy, sandboxExec, sandboxFork, sandboxRunCommand, sandboxSave, sandboxShell, sandboxStatus, sandboxTemplates, sandboxUp, workspacePath, noWorkspaceRefusal, TAKE_STILL_S, manifestFile, vouchedFor, wholeAfterShell, wholeWriteShell, useTarget } from "./sandbox.ts";
import type { SandboxFlags, Target } from "./sandbox.ts";
import { renderSite } from "./site.ts";
import { parseFrameOrigins } from "./preview-headers.ts";
import * as stages from "./progress.ts";
import * as feed from "./state-feed.ts";
import { c, duration, heading, mask, out, pad, sym, table } from "./ui.ts";
import * as watching from "./watch.ts";


const HELP = `rlocal: run a Railway IaC file on this machine

Usage: rlocal <command> [options]

Commands:
  up                Build and start everything in .railway/railway.ts
                    and keep it following the project: an edit to the IaC file or to a
                    service's source is built and applied as you save, by rlocal's daemon
                    (rlocal status shows it, rlocal down stops it)
  plan              Show what would run, and what changed since the last up
  status            Show what is running
  check             Prove the wiring: connect along every reference in the graph
  env <service>     Show a service's resolved variables and where each comes from
  logs [service]    Show logs (-f to follow)
  run <service>     Run a cron service now
  down              Stop everything (--volumes also deletes data)
  link [<projectId>/<environmentId>]
                    No IaC file here? Link this directory to a Railway environment (--target
                    raildev for the local development one); plan, up, status and check then
                    need no flags. Without an argument: show what is linked. unlink forgets it.
                    With no link of its own, rlocal uses the Railway CLI's (railway link).
  drift [snapshot]  For a copy started --from-environment: has that environment changed since?
                    (--json: { behind, config, deployments, summary })
  sandbox up        Run the project in a Railway sandbox, reachable over the internet
  sandbox exec ...  Run an rlocal command inside that sandbox (check, status, logs, run)
  sandbox sh <cmd>  Run a shell command in the sandbox, in the project's directory
  sandbox fork      Fork that sandbox (--count n up to 24, --label name, --labels a,b,c, --size small|medium|large):
                    its disk and its volumes; the forks are made at the same time
  sandbox destroy   Delete the sandbox and its forks (--box <label> for one fork; --keep <label> for
                    every fork but that one)
  sandbox save <name>  Save the running sandbox as a template: its disk and a fork of its volumes
  sandbox templates    List the templates saved in the environment (--delete <name> removes one)
                    (sandbox up --from-template <name> starts a new sandbox from one: nothing to
                     build, and its own fork of the data the template was saved with)
                    (sandbox up takes --volume <service>=fork to mount a copy-on-write fork of
                    the environment's volume; --box <label> addresses a fork)
                    (sandbox up --preview-headers app serves each app's own frame headers, as
                    production does; by default the sandbox's addresses let the Railway
                    dashboard, and nothing else, show them in a frame: frame-ancestors is
                    replaced and X-Frame-Options dropped, every other header left alone)
                    (sandbox commands take --target raildev, or RLOCAL_SANDBOX_TARGET=raildev,
                    to use Railway's local development environment instead)

Options:
  -f, --file <path>         Config file (default: nearest .railway/railway.ts)
  -e, --environment <name>  Environment the file is evaluated as (default: local)
      --max-replicas <n>    Replicas to run for a service that declares more (default: 2)
      --public-domain <service=domain[@port]>
                            A real HTTPS domain that already forwards to the router, for
                            that service (repeatable; "canvas=" for the canvas page).
                            Remembered until --local-domains.
      --only <a,b>          Run only these services, plus the databases they read
      --without <a,b>       Leave these services out
      --image <service=image>
                            Run an existing image for a service in place of building it
      --mount <volume=/dir> Use a directory that already holds a volume's data (a forked
                            volume), by volume name or by its service's name
      --attach-private-network <a,b>
                            In a sandbox: let it reach these REAL services of the environment
                            (left out of the slice) at their private names. Writes to them are
                            not contained. Without it a sandbox reaches none of the environment.
                            The five above form a slice, remembered until --all.
      --from-environment <projectId>/<environmentId>
                            Plan from a live Railway environment (its services, variables,
                            volumes, domains) instead of, or beside, the IaC file. Also takes
                            an environment id alone, or a snapshot file. Remembered, with what
                            was read (kept like generated secrets), until --from-file.
                            --target raildev (or RLOCAL_TARGET) reads Railway's local
                            development environment; otherwise RAILWAY_API_TOKEN is used.
      --truth <environment|file>
                            Which one decides what runs when both exist (default: environment).
                            plan shows what differs between them either way.
      --tree <a,b>          Services you are editing: built from the working tree. Every other
                            service runs the image its environment deployed (part of the slice)
                            With no IaC file, --tree api=apps/api says where a service's code
                            is when the environment does not; it is asked for only when unclear
      --start-timeout <s>   Seconds a service may take to become ready, in place of its own
                            healthcheck timeout (also RLOCAL_START_TIMEOUT; "auto" forgets it)
      --frame-origin <origins|none>
                            up: origins (comma-separated) that may frame the addresses given
                            with --public-domain; rlocal sandbox up sets it. Remembered.
      --events <path|fd>    up: also write one JSON line per stage each service passes through
                            (also RLOCAL_EVENTS)
      --instance <name>     Run beside another copy of the same project (also RLOCAL_INSTANCE)
      --show-values         Print secret values instead of masking them
      --groups <a,b>        check: run only these groups' probes (reference, route, health, isolation)
      --json                Machine-readable output (plan, env, check)
`;

interface Flags extends Options {
  showValues: boolean;
  json: boolean;
  follow: boolean;
  volumes: boolean;
  watch: boolean;
  /** up: do not leave a follower behind (src/watch.ts). */
  noWatch?: boolean;
  /** up, as run by the follower: quiet, only while the project is running, and it starts no follower of its own. */
  reapply?: boolean;
  /** up: be the project's apply server (src/apply-client.ts): stay, and apply when asked. */
  serve?: boolean;
  /** up --serve: started as the command of a durable session in a sandbox, possibly before the project is up: wait for it instead of leaving. */
  durable?: boolean;
  events?: string;
  /** up, as run by the daemon: aborted when a newer generation arrives; a build stops, anything after the builds does not. */
  abort?: AbortSignal;
  /** check: run only these groups' probes. */
  groups?: Array<CheckResult["group"]>;
  positional: string[];
}

const list = (value: string) => value.split(",").map(item => item.trim()).filter(Boolean);

function parse(argv: string[]): { command: string; flags: Flags } {
  const flags: Flags = { environment: "local", maxReplicas: 2, cwd: process.cwd(), ...(process.env.RLOCAL_INSTANCE ? { instance: process.env.RLOCAL_INSTANCE } : {}), showValues: false, json: false, follow: false, volumes: false, watch: false, positional: [] };
  let command = "";
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const value = () => {
      const next = argv[(index += 1)];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === "-f" && command === "logs") flags.follow = true;
    else if (arg === "-f" || arg === "--file") flags.file = value();
    else if (arg === "-e" || arg === "--environment") flags.environment = value();
    else if (arg === "--max-replicas") flags.maxReplicas = Math.max(1, Number(value()) || 1);
    else if (arg === "--instance") flags.instance = value();
    else if (arg === "--public-domain") {
      const [name, domain] = value().split("=");
      if (!name || !domain) throw new Error("--public-domain takes service=domain");
      (flags.publicDomains ??= {})[name] = domain.replace(/^https?:\/\//, "").replace(/\/(?=@|$)/, "");
    } else if (arg === "--local-domains") flags.publicDomains = {};
    else if (arg === "--only") (flags.slice ??= {}).only = [...(flags.slice.only ?? []), ...list(value())];
    else if (arg === "--without") (flags.slice ??= {}).without = [...(flags.slice.without ?? []), ...list(value())];
    else if (arg === "--attach-private-network") (flags.slice ??= {}).attach = [...(flags.slice.attach ?? []), ...list(value())];
    else if (arg === "--image" || arg === "--mount") {
      const [name, ...rest] = value().split("=");
      const target = rest.join("=");
      if (!name || !target) throw new Error(`${arg} takes ${arg === "--image" ? "service=image" : "volume=/directory"}`);
      if (arg === "--mount" && !target.startsWith("/")) throw new Error(`--mount needs an absolute directory, got ${target}`);
      ((flags.slice ??= {})[arg === "--image" ? "images" : "mounts"] ??= {})[name] = target;
    } else if (arg === "--tree") {
      // `api` or `api=apps/api` (no IaC file: where its code is; src/link.ts).
      for (const item of list(value())) {
        const [name, ...rest] = item.split("=");
        if (!name) throw new Error("--tree takes service names, or service=directory");
        (flags.slice ??= {}).tree = [...(flags.slice.tree ?? []), name];
        if (rest.length) (flags.treeDirs ??= {})[name] = rest.join("=");
      }
    }
    else if (arg === "--from-environment") flags.fromEnvironment = value();
    else if (arg === "--from-file") flags.fromFile = true;
    else if (arg === "--truth") {
      const truth = value();
      if (truth !== "environment" && truth !== "file") throw new Error("--truth takes environment or file");
      flags.truth = truth;
    } else if (arg === "--target") {
      const target = value();
      if (target !== "railway" && target !== "raildev") throw new Error(`Unknown target "${target}". Use railway or raildev.`);
      flags.target = target;
    } else if (arg === "--start-timeout") {
      const seconds = value();
      if (seconds !== "auto" && !(Number(seconds) > 0)) throw new Error("--start-timeout takes a number of seconds, or auto");
      flags.startTimeout = seconds === "auto" ? 0 : Number(seconds);
    } else if (arg === "--frame-origin") flags.frameOrigins = parseFrameOrigins(value());
    else if (arg === "--events") flags.events = value();
    else if (arg === "--all") flags.slice = {};
    else if (arg === "--show-values") flags.showValues = true;
    else if (arg === "--json") flags.json = true;
    else if (arg === "--follow") flags.follow = true;
    else if (arg === "--watch" || arg === "-w") flags.watch = true;
    else if (arg === "--no-watch") flags.noWatch = true;
    else if (arg === "--reapply") flags.reapply = true;
    else if (arg === "--serve") flags.serve = true;
    else if (arg === "--durable") flags.durable = true;
    else if (arg === "--groups") flags.groups = parseGroups(value());
    else if (arg === "--volumes" || arg === "-v") flags.volumes = true;
    else if (arg === "-h" || arg === "--help") command ||= "help";
    else if (arg.startsWith("-")) throw new Error(`Unknown option ${arg}`);
    else if (!command) command = arg;
    else flags.positional.push(arg);
  }
  return { command: command || "help", flags };
}

// `rlocal sandbox <up|fork|save|templates|exec|sh|run|status|destroy> [...]`. For up and exec, arguments after
// the subcommand go to the rlocal that runs inside the sandbox, apart from those that address the sandbox itself.
async function sandbox(argv: string[]): Promise<void> {
  const [sub = "status", ...rest] = argv;
  // performance.now() counts from this process's start: what Node and the imports took.
  mark("cli:start", { command: `sandbox ${sub}`, sinceProcessStartMs: Math.round(performance.now()) });
  process.once("exit", code => mark("cli:exit", { command: `sandbox ${sub}`, code }));
  const own: SandboxFlags = { idleMinutes: 120 };
  const inner: string[] = [];
  let target = process.env.RLOCAL_SANDBOX_TARGET || "railway";
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    // `sandbox run`: what follows -- is the command's, word for word; none of it is an option of this verb.
    if (arg === "--" && sub === "run") {
      inner.push(...rest.slice(index));
      break;
    }
    if (arg === "--target") target = rest[(index += 1)] ?? "";
    else if (arg === "--railway-project") own.project = rest[(index += 1)];
    else if (arg === "--railway-environment") own.environment = rest[(index += 1)];
    else if (arg === "--idle-minutes") own.idleMinutes = Number(rest[(index += 1)]) || 120;
    else if (arg === "--volume") {
      const [name, how] = (rest[(index += 1)] ?? "").split("=");
      if (!name || !how) throw new Error("--volume takes service=fork or service=new");
      (own.volumes ??= {})[name] = how;
    } else if (arg === "--box") own.box = rest[(index += 1)];
    else if (arg === "--count") own.count = Number(rest[(index += 1)]) || 1;
    else if (arg === "--label") own.label = rest[(index += 1)];
    else if (arg === "--labels") own.labels = (rest[(index += 1)] ?? "").split(",").map(name => name.trim()).filter(Boolean);
    else if (arg === "--size") own.size = rest[(index += 1)];
    else if (arg === "--keep" && sub === "destroy") own.keep = rest[(index += 1)];
    else if (arg === "--log-dir") own.logDir = rest[(index += 1)];
    else if (arg === "--no-auto-template") own.autoTemplate = false;
    else if (arg === "--template-data") own.templateData = true;
    else if (arg === "--preview-headers" || arg.startsWith("--preview-headers=")) {
      const how = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : rest[(index += 1)];
      if (how !== "app" && how !== "dashboard") throw new Error("--preview-headers takes dashboard (the default: the Railway dashboard may frame this sandbox's addresses) or app (serve the app's own headers, as production does)");
      own.previewHeaders = how;
    } else if (arg === "--from-template") {
      own.template = rest[(index += 1)];
      if (!own.template) throw new Error("--from-template takes the name of a saved template (rlocal sandbox templates lists them)");
    } else if (arg === "--delete" && sub === "templates") {
      own.deleteTemplate = rest[(index += 1)];
      if (!own.deleteTemplate) throw new Error("--delete takes the name of the template to delete");
    } else inner.push(arg);
  }
  if (target !== "railway" && target !== "raildev") throw new Error(`Unknown sandbox target "${target}". Use railway or raildev.`);
  // Where the workspace path cannot run the command is refused, in words; nothing falls back to the old path.
  const refused = noWorkspaceRefusal(target);
  if (refused) throw new Error(refused);
  // Nothing runs on this machine, so this machine's Docker is not asked: a local copy of the project must not block a sandbox.
  let loaded: Loaded;
  try {
    loaded = loadForSandbox({ cwd: process.cwd(), ...(process.env.RLOCAL_INSTANCE ? { instance: process.env.RLOCAL_INSTANCE } : {}) });
  } catch (error) {
    // A file that no longer evaluates is exactly when the follower has something to say: what failed, and what still serves.
    const lines = sub === "status" ? watching.followersHere(process.cwd()).filter(status => status.options.sandbox?.target === target).flatMap(status => watching.followingLines(status)) : [];
    if (lines.length === 0) throw error;
    process.stderr.write(`${c.red("error")} ${error instanceof Error ? error.message : String(error)}\n\n`);
    for (const text of lines) out(/FAILED/.test(text) ? c.red(text) : c.dim(text));
    process.exitCode = 1;
    return;
  }
  mark("cli:loaded");
  if (target !== "railway") await useTarget(target as Target);
  mark("cli:target-ready");
  switch (sub) {
    case "up":
      // What the working tree changes against its git HEAD travels with the sync (src/state-feed.ts):
      // before it for a sandbox that exists, so the edit shows while it rebuilds; after it for a new one.
      await feed.shipChanges(loaded, own);
      mark("changes:shipped-before");
      {
        // One apply into the sandbox at a time (the lock is src/watch.ts `applyLock`; nothing follows a tree any more).
        const release = await watching.applyLock(loaded.evaluated.root, undefined, "sandbox-apply");
        mark("apply-lock:held");
        try {
          process.exitCode = await sandboxUp(loaded, own, inner);
        } finally {
          release();
        }
      }
      mark("sandbox-up:end", { code: Number(process.exitCode ?? 0) });
      // Nothing follows this machine's tree into a raildev sandbox: the sandbox holds the workspace and its daemon
      // watches it. A follower that an earlier version left for this sandbox is stopped.
      if (workspacePath()) {
        if (process.exitCode === 0 && watching.stopFollowing(loaded.state.dir, { target: target as Target }, "the sandbox is the workspace: its daemon watches it")) mark("follower:stopped");
      }
      // After the sync, for a sandbox that did not exist before it; nothing is sent when it is what was sent before.
      await feed.shipChanges(loaded, own);
      mark("changes:shipped-after");
      return;
    case "fork":
      // A follower left by an earlier version is stopped: a fork's code is its own workspace, and nothing follows a tree into it.
      if (watching.stopFollowing(loaded.state.dir, { target: target as Target }, "the sandbox was forked: a fork holds its own workspace")) mark("follower:stopped");
      process.exitCode = await sandboxFork(loaded, own);
      return;
    case "save":
      process.exitCode = await sandboxSave(loaded, own, inner[0]);
      return;
    case "templates":
      process.exitCode = await sandboxTemplates(loaded, own, { json: inner.includes("--json") });
      return;
    case "exec":
      // Stopping the project in the sandbox stops following it.
      if (inner[0] === "down") watching.stopFollowing(loaded.state.dir, { target: target as Target, ...(own.box ? { box: own.box } : {}) }, "the project was stopped in the sandbox");
      process.exitCode = await sandboxExec(loaded, inner, own);
      return;
    case "sh":
      process.exitCode = await sandboxShell(loaded, inner.join(" "), own);
      return;
    case "run":
      // A command in the sandbox's workspace through its daemon, on the held connection (the workspace path): with
      // --once <name> it is started at most once under that name, however often it is asked for (src/sandbox.ts).
      process.exitCode = await sandboxRunCommand(loaded, own, parseRunArgs(inner));
      return;
    case "status":
      sandboxStatus(loaded);
      for (const follower of watching.allFollowing(loaded.state.dir).filter(status => status.options.sandbox?.target === target)) for (const text of watching.followingLines(follower)) out(c.dim(text));
      return;
    case "destroy":
      if (own.keep) {
        for (const follower of watching.allFollowing(loaded.state.dir).filter(status => status.options.sandbox?.target === target && status.options.sandbox.box && status.options.sandbox.box !== own.keep)) watching.stopFollowing(loaded.state.dir, follower.options.sandbox, "the fork was destroyed");
      } else if (own.box && own.box !== "base") watching.stopFollowing(loaded.state.dir, { target: target as Target, box: own.box }, "the fork was destroyed");
      else for (const follower of watching.allFollowing(loaded.state.dir).filter(status => status.options.sandbox?.target === target)) watching.stopFollowing(loaded.state.dir, follower.options.sandbox, "the sandbox was destroyed");
      mark("follower:stopped");
      return sandboxDestroy(loaded, own);
    default:
      throw new Error(`Unknown sandbox command "${sub}". Use up, fork, save, templates, exec, sh, run, status or destroy.`);
  }
}

async function main(): Promise<void> {
  if (process.argv[2] === "sandbox") return sandbox(process.argv.slice(3));
  const { command, flags } = parse(process.argv.slice(2));
  switch (command) {
    case "help":
      out(HELP);
      return;
    case "up":
      return up(flags);
    case "plan":
      return plan(flags);
    case "status":
    case "ps":
      return status(flags);
    case "check":
      return runCheck(flags);
    case "env":
      return env(flags);
    case "logs":
      return logs(flags);
    case "run":
      return runCron(flags);
    case "down":
      return down(flags);
    case "link":
      for (const text of await linkCommand({ cwd: flags.cwd, ...(flags.positional[0] ? { ref: flags.positional[0] } : {}), ...(flags.target ? { target: flags.target } : {}) })) out(text);
      return;
    case "unlink":
      for (const text of unlinkCommand({ cwd: flags.cwd, ...(flags.target ? { target: flags.target } : {}) })) out(text);
      return;
    case "drift": {
      // "Production moved": the snapshot this copy started from (--from-environment), compared with the environment now.
      const result = await (await import("./drift.ts")).readDrift(flags.positional[0] ?? flags.cwd, flags.target ?? ((process.env.RLOCAL_TARGET || process.env.RLOCAL_SANDBOX_TARGET || "railway") as "railway" | "raildev"));
      if (flags.json) out(JSON.stringify(result, null, 2));
      else for (const text of [result.behind ? `${result.environment.name} of ${result.project.name} moved since this copy was started (${result.snapshotAt}):` : `Up to date with ${result.environment.name} of ${result.project.name} (as read ${result.snapshotAt}).`, ...result.summary.map(line => `  ${line}`)]) out(text);
      return;
    }
    default:
      throw new Error(`Unknown command "${command}". Run rlocal --help.`);
  }
}

function requireDocker(): void {
  if (!dockerAvailable()) throw new Error("Docker is not running. rlocal needs a Docker daemon with Compose (Docker Desktop, OrbStack, Colima).");
}

function banner(loaded: Loaded): void {
  const { evaluated, plan } = loaded;
  const count = evaluated.project.resources.filter(resource => resource.type !== "group").length;
  const live = loaded.environment;
  if (live?.truth === "environment") {
    // Planned from a live environment: say which, and how old what was read is.
    out(
      `${c.bold(plan.project)}  ${sym.dot}  environment ${c.bold(live.environment.name)} of ${live.project.name}  ${sym.dot}  ${count} resources  ${sym.dot}  ` +
        c.dim(live.fresh ? `read from ${live.endpoint} just now` : `as read from ${live.endpoint} at ${live.fetchedAt.replace(/\.\d+Z$/, "Z")}`),
    );
    // No IaC file: one line on which link named the environment (src/link.ts).
    if (live.linked) out(c.dim(live.linked.notice));
    return;
  }
  out(
    `${c.bold(plan.project)}  ${sym.dot}  ${relative(process.cwd(), evaluated.file) || evaluated.file}  ${sym.dot}  ${count} resources  ${sym.dot}  ` +
      c.dim(`evaluated offline in ${duration(evaluated.ms)} as "${plan.environment}"`),
  );
}

function describe(service: LocalService, root: string): string {
  const parts: string[] = [];
  if (service.build?.clone) {
    parts.push(`${service.build.builder} ${c.dim(`github.com/${service.build.clone.repo}`)}`);
  } else if (service.build) {
    parts.push(`${service.build.builder} ${c.dim(`./${relative(root, service.build.context) || "."}`)}`);
  } else if (service.deployed) {
    parts.push(`deployed ${c.dim(service.deployed.image + (service.deployed.digest && service.image.includes("@") ? `@${service.deployed.digest.replace(/^sha256:/, "").slice(0, 12)}` : ""))}`);
  } else {
    parts.push(c.dim(service.image));
  }
  if (service.preDeploy.length) parts.push("pre-deploy");
  if (service.healthcheck?.path) parts.push(`health ${service.healthcheck.path}`);
  if (service.cron) parts.push(`cron ${service.cron}`);
  if (service.replicas > 1) parts.push(`${service.replicas} replicas`);
  if (service.volumes.length) parts.push(`volume ${service.volumes.map(volume => volume.mountPath).join(", ")}`);
  return parts.join(c.dim(" · "));
}

function kindLabel(service: LocalService): string {
  if (service.kind === "database") return service.engine ?? "database";
  if (service.cron) return service.kind === "function" ? "cron fn" : "cron";
  return service.kind === "code" ? "service" : service.kind;
}

function address(service: LocalService): string {
  if (service.publicUrl) return c.cyan(service.publicUrl);
  if (service.tcp.length) return c.cyan(`localhost:${service.tcp[0]!.host}`);
  return c.dim(service.cron ? "on schedule" : "private");
}

function resourceTable(plan: LocalPlan): string {
  const rows = plan.services.map(service => [c.bold(service.name), c.dim(kindLabel(service)), describe(service, plan.root), address(service)]);
  for (const bucket of plan.buckets) {
    rows.push([c.bold(bucket.name), c.dim("bucket"), c.dim(`S3-compatible, bucket ${bucket.bucket}`), c.cyan(plan.storage!.hostEndpoint)]);
  }
  return table(rows);
}

function notes(plan: LocalPlan): void {
  const print = (symbol: string, list: LocalPlan["warnings"], style: (text: string) => string) => {
    const subjectWidth = Math.max(...list.map(note => note.subject.length));
    for (const note of list) {
      const lines = wrapText(note.message, 92 - subjectWidth);
      lines.forEach((text, index) => out(`  ${index ? " " : symbol}  ${pad(index ? "" : c.bold(note.subject), subjectWidth)}  ${style(text)}`));
    }
  };
  if (plan.warnings.length) {
    heading("Needs attention");
    print(sym.warn, plan.warnings, text => text);
  }
  if (plan.notEmulated.length) {
    heading("Different from Railway");
    print(sym.dot, plan.notEmulated, c.dim);
  }
}

function wrapText(text: string, size: number): string[] {
  const lines: string[] = [];
  let current = "";
  for (const word of text.split(" ")) {
    if (current && current.length + word.length + 1 > size) {
      lines.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

// ---- up ------------------------------------------------------------------

// Progress lines are printed one at a time as things finish, so their columns
// are sized up front rather than by `table`.
function progress(plan: LocalPlan): (symbol: string, name: string, detail: string, tail?: string) => void {
  const names = [...plan.services.map(service => service.name), ...plan.buckets.map(bucket => bucket.name), "scheduler", "router"];
  const nameWidth = Math.max(...names.map(name => name.length));
  return (symbol, name, detail, tail = "") => out(`  ${symbol}  ${pad(c.bold(name), nameWidth)}  ${tail ? pad(detail, 46) : detail}  ${tail}`.trimEnd());
}

/**
 * `rlocal up --watch` is a watcher in this process. The daemon already watches the workspace and applies each edit,
 * so a second one would apply every edit twice, or race it: on the workspace path it is refused, before anything is
 * started. It still runs under the `0` escape, and is deleted with the old path.
 */
const WATCH_REFUSED = "Nothing was started: rlocal up --watch is not a way to run any more. The daemon that rlocal up starts watches the project itself and makes each edit live as it is saved (its dev server reloads it; an image is built only for an edit that changes what the image is made from); a second watcher in this terminal would apply every edit twice. Run rlocal up (rlocal status shows the daemon, rlocal logs -f follows the services).";

async function up(flags: Flags): Promise<void> {
  if (flags.watch) throw new Error(WATCH_REFUSED);
  requireDocker();
  if (flags.serve) return serve(flags);
  // In a sandbox, on the workspace path: a disk that is a copy is made ready before anything is applied to it.
  if (process.env.RLOCAL_DAEMON === "external" && !flags.reapply) await readyBeforeUp(flags);
  // One apply of a project at a time: this one and any other `rlocal up` of it take turns (src/watch.ts `applyLock`).
  const release = await watching.applyLock(flags.cwd, flags.file);
  let loaded: Loaded | undefined;
  try {
    loaded = await upOnce(flags);
  } finally {
    release();
  }
  if (!loaded) return;
  // The next edit is applied by a process that is already running.
  ensureServer(flags, loaded);
  if (flags.reapply) return;
  // The daemon itself watches the tree and builds each generation (docs/design/workspace.md). A follower left by
  // older code is stopped.
  watching.stopFollowing(loaded.state.dir, undefined, "the daemon watches the workspace");
  // `--no-watch` / RLOCAL_NO_WATCH ruled (decision dev-command-is-found-not-asked): the
  // daemon is what serves the workspace, and it always makes an edit live; there is no "none" to ask for. The flag
  // is accepted and said to change nothing.
  out(c.dim(`  The daemon is watching the workspace: an edit reaches each service as it is saved (a dev server reloads, or the service is restarted, or its image is rebuilt; rlocal status says which).${flags.noWatch ? " --no-watch does not change that." : ""}`));
}

/**
 * Before an `rlocal up` in a sandbox applies anything: if the daemon says this disk is a copy that nobody has made
 * ready, the up asks for the ready procedure itself (src/apply-client.ts `upOnLock`), as a restore that leaves the
 * services to this up: carried workload containers are removed, the guard is installed and verified, the branch is
 * kept, the manifest takes this sandbox's id. Runs that ran once are kept as run (the client's own choice for a start
 * the up is told nothing of the data's identity, and every pre-deploy step runs for the same reason.
 * A daemon that does not answer in the bound is left to the wait at the end of the up, which says what it found.
 */
async function readyBeforeUp(flags: Flags): Promise<void> {
  const root = resolve(flags.cwd);
  const stateDir = serverStateDir(root) ?? join(root, ".railway", "local");
  const seen = async (): Promise<LockSeen | undefined> => {
    const answer = await requestServer(stateDir, "/state", {}).catch(() => undefined);
    return answer?.status === 200 ? (answer.reply as LockSeen) : undefined;
  };
  const deadline = Date.now() + 120_000;
  // The client starts the daemon's session just before this up: it is given half a minute to listen.
  let state = await seen();
  for (const until = Date.now() + 30_000; !state && Date.now() < until; state = await seen()) await new Promise(done => setTimeout(done, 250));
  for (;;) {
    const decided = upOnLock(state);
    mark("up:lock-before", { lock: state?.lock ?? "no answer", action: decided.action });
    if (decided.action === "go") return;
    if (decided.action === "refuse") throw new Error(`rlocal's daemon answers, but ${decided.why}; nothing is applied. ${state?.lock === "failed" ? "A sandbox that failed to become ready is not used: start another." : "It is lifted by whoever set it (a seal by its unseal; closing is final)."}`);
    if (decided.action === "ready") {
      out(c.dim(`  ${decided.why}; nobody has asked for it, so this up makes the copy ready first`));
      // What the data is, is not this caller's to say: it does not know how the copy was made. The daemon reads it from the disk.
      const answer = await requestServer(stateDir, "/ready", { kind: "restore", start: false, ...(process.env.RAILWAY_SANDBOX_ID ? { id: process.env.RAILWAY_SANDBOX_ID } : {}) }).catch(() => undefined);
      state = answer?.status === 200 ? (answer.reply as LockSeen) : await seen();
      if (state?.lock === "open") return void mark("up:made-ready", { ok: true });
      // Still preparing after the procedure returned: it stopped at a step it cannot pass by itself (step 8 waits for the environment's variables from a client).
      if (state?.lock === "preparing" && (state.step?.n ?? 0) > 0) throw new Error(`this sandbox's disk is a copy and the ready procedure stopped at step ${state.step!.n} (${state.step!.what}); nothing is applied until it is through`);
    }
    if (Date.now() >= deadline) throw new Error(`rlocal's daemon answers, but ${lockLine(state) ?? "it did not say its lock"} after 120 s; nothing is applied`);
    await new Promise(done => setTimeout(done, 500));
    state = await seen();
  }
}

// ---- the apply server ------------------------------------------------------
//
// A project that is up keeps one rlocal process beside it (`rlocal up --serve`,
// detached, started by `up`). It applies the working tree when asked over a
// Unix socket (src/apply-client.ts; bin/rlocal asks it for `up --reapply`), so
// an edit does not pay for starting Node, loading rlocal and checking Docker's
// plugins every time. It runs the same `upOnce` a fresh `rlocal up --reapply`
// runs, one request at a time, under the same lock. It goes when the project
// is stopped, when rlocal's own source changes (the next `up` starts a new
// one), or when another server takes its place.

/** What rlocal's own source looks like now: a server started from other code does not answer for this one. */
function sourceStamp(): string {
  const directory = dirname(fileURLToPath(import.meta.url));
  try {
    return String(Math.max(...readdirSync(directory).filter(name => name.endsWith(".ts")).map(name => statSync(join(directory, name)).mtimeMs)));
  } catch {
    return "unknown";
  }
}

/** The arguments an `up --reapply` for these flags carries after those two words: what the daemon is started with, and what says whether a running one was started the same way. */
function reapplyArgs(flags: Flags): string[] {
  return [...(flags.file ? ["--file", flags.file] : []), ...(flags.environment !== "local" ? ["--environment", flags.environment] : []), ...(flags.maxReplicas !== 2 ? ["--max-replicas", String(flags.maxReplicas)] : [])];
}

/** The port in HOLD_PORT_FILE, chosen (a free one) and written if there is none yet. */
async function ensureHoldPort(stateDir: string): Promise<number> {
  const file = join(stateDir, HOLD_PORT_FILE);
  try {
    const have = Number((await import("node:fs")).readFileSync(file, "utf8").trim());
    if (Number.isInteger(have) && have > 1023) return have;
  } catch {}
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "0.0.0.0", () => {
      const chosen = (probe.address() as { port: number }).port;
      probe.close(() => resolve(chosen));
    });
  });
  writeFileSync(file, `${port}\n`, { mode: 0o600 });
  return port;
}

/** What a daemon's record says it is: one that builds each generation itself. A record without it is older code's, and is replaced. */
const SERVER_MODE = "workspace";

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Whether `pid` is an rlocal daemon by its command line (a pid from a record may be anything after a reboot). The
 * counted session of a sandbox has the same command line (`up --serve --durable`) and is not one: the daemon it
 * starts carries RLOCAL_DAEMON_DETACHED, read from the process's own environment where that can be read.
 */
const isDaemon = (pid: number): boolean => {
  const listed = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  if (listed.status !== 0) return true;
  if (!/\bup\b.*--serve\b/.test(listed.stdout ?? "")) return false;
  // Code that titles its processes says which it is.
  const role = serveRole(listed.stdout ?? "");
  if (role) return role === "daemon";
  if (!/--durable\b/.test(listed.stdout ?? "")) return true;
  try {
    const env = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
    return !(env.some(line => line.startsWith("RAILWAY_SANDBOX_ID="))) || env.includes("RLOCAL_DAEMON_DETACHED=1");
  } catch {
    return true;
  }
};

/** Whether `pid` is an rlocal `up --serve` process by its command line: a daemon or a sandbox's counted session. */
const looksServe = (pid: number): boolean => /\bup\b.*--serve\b/.test(spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).stdout ?? "");

/** Makes sure this project has an apply server from this code and with these arguments. Returns at once. */
function ensureServer(flags: Flags, loaded: Loaded): void {
  if (process.env.RLOCAL_NO_SERVER) return;
  // In a sandbox the daemon is the command of a durable session the client starts (`rlocal up --serve --durable`):
  // `up` does not start one of its own, it only waits for that one to answer.
  if (process.env.RLOCAL_DAEMON === "external") return;
  try {
    const args = reapplyArgs(flags);
    const found = readServer(loaded.state.dir);
    // A record of another boot or another machine (a copied disk) names nobody here: not believed, and its pid is not signalled.
    const record = found && !recordStale(found) ? found : undefined;
    if (record && pidAlive(record.pid) && record.stamp === sourceStamp() && JSON.stringify(record.args) === JSON.stringify(args) && record.instance === (flags.instance ?? "") && record.mode === SERVER_MODE && existsSync(record.socket)) return;
    // One starting already (an `up` and the follower's first apply can both get here): it has not opened its socket yet.
    if (record && pidAlive(record.pid) && record.stamp === sourceStamp() && Date.now() - Date.parse(record.startedAt) < 10_000 && JSON.stringify(record.args) === JSON.stringify(args) && record.instance === (flags.instance ?? "") && record.mode === SERVER_MODE) return;
    if (record && pidAlive(record.pid) && record.pid !== process.pid && isDaemon(record.pid)) {
      try {
        process.kill(record.pid, "SIGTERM");
      } catch {}
    }
    const { FORCE_COLOR: _colour, RLOCAL_TIMING_FILE: _timing, RLOCAL_EVENTS: _events, ...env } = process.env;
    const child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", fileURLToPath(import.meta.url), "up", "--serve", ...args], { cwd: flags.cwd, detached: true, stdio: "ignore", env: { ...env, NO_COLOR: "1", RLOCAL_INSTANCE: flags.instance ?? "", RLOCAL_NO_WATCH: "1" } });
    child.unref();
    // Recorded at once, so `down` can stop it even before it has started listening; it rewrites this when it does.
    if (child.pid) {
      const record: ServerRecord = { pid: child.pid, socket: socketPath(loaded.state.dir), stamp: sourceStamp(), startedAt: new Date().toISOString(), args, instance: flags.instance ?? "", mode: SERVER_MODE, sandbox: process.env.RAILWAY_SANDBOX_ID ?? "" };
      writeFileSync(join(loaded.state.dir, SERVER_FILE), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    }
  } catch {
    // Without a server an edit is applied the long way.
  }
}

function stopServer(stateDir: string): void {
  const record = readServer(stateDir);
  // Only a daemon of this machine is told to go: a copied or older-boot record's pid is some other process.
  if (record && !recordStale(record) && pidAlive(record.pid) && isDaemon(record.pid)) {
    try {
      process.kill(record.pid, "SIGTERM");
    } catch {}
  }
  rmSync(join(stateDir, SERVER_FILE), { force: true });
}

/** Beside the session's pid file: when and why the last session ended, for whoever asks why a sandbox went (or is about to). */
const ALIVE_ENDED_FILE = "alive.ended.json";
const aliveEnded = (stateDir: string): { at: string; why: string } | undefined => {
  try {
    return JSON.parse(readFileSync(join(stateDir, ALIVE_ENDED_FILE), "utf8")) as { at: string; why: string };
  } catch {
    return undefined;
  }
};

/**
 * `rlocal up --serve --durable`, as a client starts it in a sandbox (the command of a durable exec session): this
 * process is the sandbox's one counted session (src/alive.ts) and the daemon is started beside it, detached, so that
 * the session can end while the daemon and the services go on until the platform takes the sandbox (design 4.6).
 */
async function alive(flags: Flags): Promise<void> {
  process.title = serveTitle("session", process.argv.slice(2));
  const root = resolve(flags.cwd);
  const stateDir = serverStateDir(root) ?? join(root, ".railway", "local");
  mkdirSync(stateDir, { recursive: true });
  const file = join(stateDir, ALIVE_FILE);
  // One session per project: an older one (a client that attached before, or older code) is told to go. Only one of
  // THIS sandbox: on a copied disk the file is the source's, and its pid may be any process of this machine; a file
  // that names no sandbox (older code) is believed only if that pid is an rlocal `up --serve` process here.
  const here = process.env.RAILWAY_SANDBOX_ID ?? "";
  const older = readAlive(stateDir);
  if (older && older.pid !== process.pid && !aliveCarried(older, here) && pidAlive(older.pid) && looksServe(older.pid)) {
    try {
      process.kill(older.pid, "SIGTERM");
    } catch {}
  }
  writeFileSync(file, aliveFileText(process.pid, here));
  rmSync(join(stateDir, ALIVE_ENDED_FILE), { force: true });
  const mine = () => readAlive(stateDir)?.pid === process.pid;
  const done = (why: string, code = 0): never => {
    if (mine()) {
      rmSync(file, { force: true });
      try {
        writeFileSync(join(stateDir, ALIVE_ENDED_FILE), `${JSON.stringify({ at: new Date().toISOString(), why })}\n`);
      } catch {}
    }
    out(`rlocal alive: ${why}; this session ends, the daemon and the services go on until the platform takes the sandbox`);
    process.exit(code);
  };
  process.on("SIGTERM", () => done("told to go"));
  process.on("SIGINT", () => done("told to go"));
  const { FORCE_COLOR: _colour, ...env } = process.env;
  const why = await aliveSession({
    fallbackLingerMs: lingerMs(Number(process.env.RLOCAL_IDLE_MINUTES) || seedIdleMinutes(root)),
    stopped: () => !mine(),
    ask: async () => {
      const answer = await requestServer(stateDir, "/alive", {});
      return answer?.status === 200 ? (answer.reply as AliveAnswer) : undefined;
    },
    startDaemon: () => {
      // Its own session, no stdio: it outlives this process and the exec that started it, and the reaper does not count it.
      const child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", fileURLToPath(import.meta.url), ...process.argv.slice(2)], { cwd: flags.cwd, detached: true, stdio: "ignore", env: { ...env, NO_COLOR: "1", RLOCAL_DAEMON_DETACHED: "1" } });
      child.unref();
    },
  });
  done(why);
}

/** How long a daemon that has taken the workspace's lock may take to listen on its socket before it gives the workspace up. */
const DAEMON_LISTEN_MS = 60_000;

/** In a daemon: its guard record (src/isolation.ts `guardAtStart`), which an apply in this process also writes. */
let daemonGuard: ReturnType<typeof guardAtStart> | undefined;

async function serve(flags: Flags): Promise<void> {
  if (flags.durable && process.env.RAILWAY_SANDBOX_ID && !process.env.RLOCAL_DAEMON_DETACHED) return alive(flags);
  process.title = serveTitle("daemon", process.argv.slice(2));
  // Every synchronous child process that holds this process for 100 ms or more is kept for /state (`loop.blocks`).
  watchSyncCalls();
  // What this daemon is (its record, its lock, whether an apply is its to run) goes by the arguments it was started
  // with; what it plans and applies with goes by the last applied `up` (src/applied-plan.ts), read here and again
  // each time an `up` hands its plan over (`/plan` below).
  const started = flags;
  let first = await load(flags);
  const stateDir = first.state.dir;
  const appliedPlan = new DaemonPlan<Flags, Loaded>(stateDir, started, load);
  appliedPlan.current = first;
  if (readAppliedPlan(stateDir)) {
    try {
      first = await appliedPlan.start();
      flags = appliedPlan.flags;
    } catch {
      // The record does not load here (say, a tree for an environment since forgotten): the daemon's own arguments stand.
    }
  }
  const slug = first.plan.slug;
  const socket = socketPath(stateDir);
  const stamp = sourceStamp();
  const recordFile = join(stateDir, SERVER_FILE);
  const mine = () => readServer(stateDir)?.pid === process.pid;
  // The socket's path is this process's to remove only once this process listens on it: until then it is another daemon's.
  let listening = false;
  // And only while the record still names this process: two daemons started at the same moment both listen (the
  // second removes the first's path to do it and takes the record), and the first, leaving, must not remove the path
  // that is by then the second's. (Found live: a resumed sandbox whose daemon was alive with no socket path, for good.)
  // One daemon per workspace: the lock, taken below before anything is watched and held until this process exits.
  const lockFile = join(stateDir, DAEMON_LOCK_FILE);
  let locked = false;
  const leave = (code = 0): never => {
    if (mine()) {
      rmSync(recordFile, { force: true });
      if (listening) rmSync(socket, { force: true });
    }
    if (locked) dropDaemonLock(lockFile, process.pid);
    process.exit(code);
  };
  process.on("SIGTERM", () => leave());
  process.on("SIGINT", () => leave());

  let queue: Promise<void> = Promise.resolve();
  let busy = 0;
  /** Set below, with dev mode's own state: what was learned of the dev containers is forgotten after every apply. */
  let forgetDevContainers: ((output?: boolean) => void) | undefined;
  // The plan as last applied by this daemon: what the hold and the labels judge a change by. An apply that loads a
  // newer one (the definition was edited) puts it here.
  let current = first;
  onApplied = loaded => {
    if (loaded.plan.slug === slug) current = loaded;
  };
  // Dev mode. The plan last applied, with how an edit reaches each service written on it, as the Compose file that
  // was applied has it (a caller's own `up` applies in another process: the file is read again when it changes).
  let devStamp = -1;
  let devPlanOf: LocalPlan | undefined;
  /** The services the applied Compose file runs (a slice leaves the others out), by key. */
  let appliedKeys = new Set<string>();
  const devPlan = (): LocalPlan => {
    const file = join(stateDir, "compose.json");
    let stamp = 0;
    try {
      stamp = statSync(file).mtimeMs;
    } catch {}
    if (stamp !== devStamp || devPlanOf !== current.plan) {
      let applied: Record<string, unknown> | undefined;
      try {
        applied = (JSON.parse(readFileSync(file, "utf8")) as { services?: Record<string, unknown> }).services;
      } catch {}
      const modes = appliedModes(applied);
      appliedKeys = new Set(Object.keys(modes));
      annotateDev(current.plan, stateDir, Object.values(modes).includes("dev") ? "dev" : "production", service => imageFacts(service, current.state));
      // What runs is what was applied: a service whose containers run the image as built is that, whatever it could have.
      for (const service of current.plan.services) {
        if (!service.dev || modes[service.key] === "dev") continue;
        delete service.dev;
        service.mode = "production image";
        service.modeChosen = "its containers run the image as built";
      }
      devStamp = stamp;
      devPlanOf = current.plan;
    }
    return current.plan;
  };
  /** The production set that is up beside the dev servers (src/beside.ts), as this daemon started it; undefined: none. */
  let besideNow: { up: BesideUp; stores: BesideRendered["stores"]; images: Record<string, string>; /** Each built service's build record as the set was started: its image, and whether it is of the tree as it was then. */ built?: Record<string, { image: string; current: boolean } | undefined>; routes: Array<{ service: string; host: string; url: string }>; consumersRan?: Record<string, number> } | undefined;
  /** This daemon's removal, at its start, of a set an earlier one left: no set is started before it has ended. */
  let besideCleared: Promise<void> = Promise.resolve();
  /** A service whose dev server failed after an edit: said in /state until an edit or an apply makes it live again. */
  const devFailed = new Map<string, { at: string; lines: string[] }>();
  /** Per service: the time of the output last taken as a reload. Output up to it is never an edit's evidence again. */
  const lastEvidence = new Map<string, number>();
  let lastSyncEnd = 0;
  /** Container name -> its address, for the health asked after a reload; forgotten when a container is restarted or an apply ends. */
  const devAddresses = new Map<string, string>();
  const devContainers = new Map<string, string[]>();
  const devOutput = new OutputWatch();
  process.once("exit", () => devOutput.forget());
  /**
   * What was learned of the dev containers is of containers that may be others now. `output` false keeps the
   * followers of their output (after a sync that failed: the same containers, and the fix may be saved at once; a
   * follower whose container is gone ends by itself).
   */
  forgetDevContainers = (output = true): void => {
    devAddresses.clear();
    devContainers.clear();
    if (output) devOutput.forget();
    void armDev();
  };
  /**
   * The output of every dev-mode container is followed from now on, before any edit: what a dev server prints after
   * a write is known by when it reaches this process, not by Docker's stamp against this machine's clock (two
   * clocks on Docker Desktop; src/docker.ts `OutputWatch`). At the daemon's start, after every apply and after a
   * failed sync; a restart arms its own containers.
   */
  const armDev = async (): Promise<boolean> => {
    let every = true;
    try {
      const dev = devPlan().services.filter(service => service.dev && appliedKeys.has(service.key));
      const running = dev.length ? (await containersAsync(slug)).filter(row => row.state === "running") : [];
      for (const service of dev) {
        const names = running.filter(row => row.service === service.key).map(row => row.name);
        if (names.length === 0) every = false;
        await devOutput.arm(names);
      }
    } catch {
      every = false;
    }
    return every;
  };
  // A dev container that was replaced or restarted by someone else (a caller's own `rlocal up`, Docker's restart):
  // its follower ends, and the one that took its place is followed, once it runs (asked a few times, then left to
  // the next edit or apply).
  let rearming: NodeJS.Timeout | undefined;
  const rearm = (tries: number): void => {
    clearTimeout(rearming);
    rearming = setTimeout(() => void armDev().then(every => void (!every && tries > 1 && rearm(tries - 1))), 2000);
    rearming.unref();
  };
  devOutput.onEnded = () => rearm(5);
  const syncDeps: SyncDeps = {
    // Listed once and kept until an apply, a restart or a failure: an edit that only reloads starts no process.
    containers: async key => {
      if (!devContainers.has(key)) devContainers.set(key, (await containersAsync(slug)).filter(row => row.service === key).map(row => row.name));
      return devContainers.get(key)!;
    },
    outputSince: async (names, sinceMs, options) => {
      await devOutput.arm(names);
      return devOutput.since(names, sinceMs, { ...options, arrival: true });
    },
    healthy: async (key, names) => {
      // Asked from this process where the container's address can be reached (Linux): a connection, not a
      // `docker exec`. On one CPU each docker command is a tenth of a second or more, and a reload is under one.
      const probed = current.plan.services.find(service => service.key === key);
      if (process.platform === "linux" && process.env.RLOCAL_PROBE !== "exec" && probed?.healthcheck?.path) {
        const missing = names.filter(name => !devAddresses.has(name));
        if (missing.length) for (const [name, address] of await addressesByName(missing)) devAddresses.set(name, address);
        if (names.every(name => devAddresses.has(name))) {
          const env = Object.fromEntries(Object.entries(probed.env).map(([name, entry]) => [name, entry.value]));
          const answers = await Promise.all(names.map(name => directProbe({ host: devAddresses.get(name)!, env, path: probed.healthcheck!.path! })?.() ?? Promise.resolve("unreachable" as ProbeAnswer)));
          if (answers.every(answer => answer === "healthy")) return true;
          if (!answers.includes("unreachable")) return false;
        }
        // Not reachable from here (or it has no address: it is not running): its own check, in the container.
        for (const name of names) devAddresses.delete(name);
      }
      const rows = await runningFor(names);
      if (rows.some(row => !row.running)) return false;
      if (!current.plan.services.find(service => service.key === key)?.healthcheck) return rows.every(row => row.forMs >= 1000);
      for (const name of names) if (!(await ownCheckPasses(name))) return false;
      return true;
    },
    restart: async names => {
      for (const name of names) devAddresses.delete(name);
      devOutput.forget(names);
      const ran = await docker(["restart", "-t", "3", ...names]);
      if (ran.status !== 0) return { ok: false, detail: ran.stderr.trim().split("\n").pop() ?? "docker restart failed" };
      // Followed from the moment Docker started each, in Docker's own words: all the new process prints, and nothing of the old one.
      const started = (await docker(["inspect", "--format", "{{.State.StartedAt}}", ...names])).stdout.trim().split("\n");
      const at = Date.now();
      names.forEach((name, index) => void devOutput.arm([name], /^\d{4}-\d{2}-\d{2}T\S+Z$/.test(started[index] ?? "") ? started[index] : undefined));
      return { ok: true, at };
    },
    preDeploy: async key => {
      const oneShot = `${key}-predeploy`;
      const row = (await containersAsync(slug)).find(each => each.service === oneShot);
      const ran = row ? await docker(["start", "-a", row.name]) : await current.compose.start(["up", "--no-deps", "--exit-code-from", oneShot, oneShot]);
      return { ok: ran.status === 0, lines: stages.lastLines(row?.name ?? containerName(current.plan, oneShot), 12) };
    },
    lastLines: async name => stages.lastLines(name, 12),
    // Whether a source file of the service names the file: git's own search of the service's directory, the edited
    // files and other prose aside (a text file may be one a server serves, so it is not prose here). Not a repository, or git failing: not known, and nothing is said "not loaded".
    named: (key, paths) =>
      new Promise(resolvedWith => {
        const service = current.plan.services.find(each => each.key === key);
        const root = first.evaluated.root;
        const context = service?.build?.context;
        if (!context) return resolvedWith(undefined);
        const names = [...new Set(paths.map(path => path.split("/").pop()!))];
        const asked = spawn("git", ["-C", root, "grep", "-q", "-I", "-F", "--untracked", ...names.flatMap(name => ["-e", name]), "--", relative(root, context) || ".", ":(exclude,glob)**/*.md", ":(exclude,glob)**/*.markdown", ":(exclude,glob)**/*.rst", ":(exclude,glob)**/*.adoc"], { stdio: "ignore" });
        const bound = setTimeout(() => asked.kill("SIGKILL"), 2000);
        asked.on("error", () => (clearTimeout(bound), resolvedWith(undefined)));
        asked.on("close", code => (clearTimeout(bound), resolvedWith(code === 0 ? true : code === 1 ? false : undefined)));
      }),
    // As root, at the mounted source: the dependency directory is the container's own volume, whoever the image runs as.
    lockfile: async key => {
      const directory = current.plan.services.find(service => service.key === key)?.build?.context;
      return directory ? ["pnpm-lock.yaml", "yarn.lock", "package-lock.json", "npm-shrinkwrap.json", "bun.lock", "bun.lockb"].find(name => existsSync(join(directory, name))) : undefined;
    },
    install: async (key, names, command) => {
      const mount = current.plan.services.find(service => service.key === key)?.dev?.mount;
      if (!mount) return { ok: false, lines: ["where the source is mounted is not known"] };
      for (const name of names) {
        const ran = await docker(["exec", "-u", "0", "-w", mount, name, "sh", "-c", command]);
        // What it printed is not relayed (an installer may print a registry's address with what authorises it): its exit says enough to build instead.
        if (ran.status !== 0) return { ok: false, lines: [`it exited ${ran.status} in ${name}`] };
      }
      return { ok: true, lines: [] };
    },
    broken: async (names, sinceMs) => {
      const dead = (await runningFor(names)).find(row => !row.running);
      if (dead) return { why: "its container is not running", lines: stages.lastLines(dead.name, 12), exited: true };
      await devOutput.arm(names);
      return readsAsBroken(devOutput.arrivedSince(names, sinceMs)) ? { why: "what it printed since the edit reads as an error", lines: stages.lastLines(names[0]!, 12) } : undefined;
    },
    now: () => Date.now(),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  };
  void armDev();
  /** An edit that needs no build (src/dev-mode.ts `classifyEdit`): made live in the containers it is already in. Undefined: a build is due. */
  /** Per service key: what the sync in flight is doing there now (src/dev-mode.ts `SYNC_STEP`). */
  const syncDoing = new Map<string, { what: string; since: string }>();
  /** The services whose dev server has reloaded since its containers last started (src/dev-mode.ts `SyncOptions.reloads`). An apply may start them anew: emptied then. */
  const reloadSeen = new Set<string>();
  /** Output older than this is not the edit's: the newest write among the target's paths (never older than two seconds before `at`), and never older than the last evidence used for the service. */
  const writtenSince = (plan: LocalPlan, target: { paths: string[] } | undefined, key: string, at: number): number => {
    const directory = plan.services.find(service => service.key === key)?.build?.context ?? "";
    let written = 0;
    for (const path of target?.paths ?? []) {
      try {
        written = Math.max(written, statSync(join(directory, path)).mtimeMs);
      } catch {}
    }
    const own = written ? Math.max(at - 2000, Math.min(Math.floor(written), Date.now())) : at - 1000;
    return Math.max(own, (lastEvidence.get(key) ?? 0) + 1);
  };
  /** Of `paths`, the services whose dev server takes the change by itself (src/dev-mode.ts `takenByItself`): asked under a hold, where nothing is started. */
  const reloadOnly = (paths: string[]): string[] => takenByItself(classifyEdit(paths, devPlan(), definitionDir())).map(target => target.key);
  /** Whether `service`'s dev server has taken `paths` by itself: read only (src/dev-mode.ts `reloadWatched`); nothing is recorded, the sync at the hold's end confirms. */
  const reloaded = async (service: string, paths: string[], context: { at: number; signal: AbortSignal }): Promise<boolean> => {
    const plan = devPlan();
    const target = takenByItself(classifyEdit(paths, plan, definitionDir())).find(each => each.key === service);
    if (!target) return false;
    return reloadWatched(target, syncDeps, { since: writtenSince(plan, target, service, context.at), signal: context.signal });
  };
  const syncing = (paths: string[], context: { signal: AbortSignal; at: number; generations: number }): Promise<{ ok: boolean; superseded?: boolean; service?: string; lines?: string[]; synced?: Record<string, { how: string; confirmed: boolean; said: string; ms: number; printedAfterMs?: number; preDeploy?: string }> }> | undefined => {
    const plan = devPlan();
    const edit = classifyEdit(paths, plan, definitionDir());
    if (edit.kind !== "sync") return undefined;
    busy += 1;
    const done = queue.then(async () => {
      try {
        const sinceOf = (key: string): number => writtenSince(plan, edit.targets.find(each => each.key === key), key, context.at);
        const outcome = await syncEdit(edit.targets, syncDeps, {
          since: sinceOf,
          signal: context.signal,
          overlap: context.generations > 1 || Date.now() - lastSyncEnd < 1000,
          startMs: key => stages.startBudget(plan.services.find(service => service.key === key), { scale: Number(process.env.RLOCAL_START_TIMEOUT_SCALE) || 1 }).seconds * 1000,
          onReady: key => core.serviceReady(key),
          onStep: (key, what) => void (what ? syncDoing.set(key, { what, since: new Date().toISOString() }) : syncDoing.delete(key)),
          reloads: reloadSeen,
        });
        lastSyncEnd = Date.now();
        const commandOf = (name: string) => plan.services.find(service => service.name === name)?.dev?.command ?? "";
        if (Object.keys(outcome.seen).length) {
          updateDevState(stateDir, record => {
            for (const [name, at] of Object.entries(outcome.seen)) (record.seen ??= {})[name] = { command: commandOf(name), at: new Date(at).toISOString() };
          });
          devStamp = -1;
        }
        for (const target of edit.targets) if (outcome.seen[target.name]) lastEvidence.set(target.key, outcome.seen[target.name]!);
        for (const name of Object.keys(outcome.synced)) devFailed.delete(name);
        if (!outcome.ok) forgetDevContainers?.(false);
        if (!outcome.ok && outcome.service) devFailed.set(outcome.service, { at: new Date().toISOString(), lines: (outcome.lines ?? []).slice(-12) });
        mark("sync:end", { ok: outcome.ok, services: edit.targets.length, superseded: Boolean(outcome.superseded), ...(outcome.buildInstead ? { buildInstead: true } : {}) });
        if (outcome.buildInstead) return { ok: false, buildInstead: outcome.buildInstead };
        return { ok: outcome.ok, ...(outcome.superseded ? { superseded: true } : {}), ...(outcome.service ? { service: outcome.service } : {}), ...(outcome.lines ? { lines: outcome.lines } : {}), synced: outcome.synced };
      } finally {
        busy -= 1;
      }
    });
    queue = done.then(() => undefined, () => undefined);
    // An install that could not be run in the dev container: the edit is what it was before, a real build.
    return done.then(async result => {
      if (!("buildInstead" in result)) return result;
      const instead = String(result.buildInstead);
      return { ...(await building({ signal: context.signal }, { RLOCAL_MODE: "dev" })), builtInstead: instead };
    });
  };
  /** The directory of the project's definition, relative to the root; undefined when everything is beside it (always affects). */
  const definitionDir = (): string | undefined => {
    const beside = relative(first.evaluated.root, dirname(first.evaluated.file)) || ".";
    if (beside === "." || beside.startsWith("..")) return undefined;
    // No file of its own (the definition is the environment's, kept in rlocal's state): `.railway`, as the follower has it.
    return beside.startsWith(".railway/") ? ".railway" : beside;
  };
  const applyOnce = async (env: Record<string, string>, write: (text: string) => void, signal?: AbortSignal): Promise<number> => {
    const saved = Object.fromEntries(PER_APPLY_ENV.map(name => [name, process.env[name]]));
    for (const name of PER_APPLY_ENV) {
      if (env[name] !== undefined) process.env[name] = env[name];
      else delete process.env[name];
    }
    const stdout = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => {
      write(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
      return true;
    }) as typeof process.stdout.write;
    let status = 0;
    const release = await watching.applyLock(flags.cwd, flags.file);
    try {
      process.exitCode = 0;
      await upOnce({ ...flags, serve: false, reapply: true, ...(signal ? { abort: signal } : {}) }, true);
      status = Number(process.exitCode ?? 0);
    } catch (error) {
      write(`error ${error instanceof Error ? error.message : String(error)}\n`);
      status = 1;
    } finally {
      release();
      mark("up:pace", { at: "end", ...paceMs() });
      mark("up:exit", { code: status, served: true });
      process.exitCode = 0;
      process.stdout.write = stdout;
      for (const name of PER_APPLY_ENV) {
        if (saved[name] !== undefined) process.env[name] = saved[name];
        else delete process.env[name];
      }
    }
    return status;
  };

  // The workspace core (src/workspace-server.ts): the watcher and generation, edit, read, run, and the barrier, on this
  // same socket. A new generation is built by this process itself; nothing else asks
  // for an apply of an edit.
  const building = ({ signal }: { signal: AbortSignal }, env: Record<string, string> = {}): Promise<{ ok: boolean; superseded?: boolean; service?: string; lines?: string[]; printed?: string[] }> => {
      busy += 1;
      let said = "";
      const done = queue.then(async () => {
        reloadSeen.clear();
        const status = await applyOnce(env, text => (said += text), signal).finally(() => (busy -= 1));
        // Whatever was applied, the dev containers may be others now.
        forgetDevContainers?.();
        if (status === SUPERSEDED_EXIT) return { ok: false, superseded: true };
        const failedLine = said.split("\n").find(text => /✗|Build failed: /.test(text)) ?? "";
        const service = /Build failed: (\S+)/.exec(said)?.[1] ?? /✗\s+(\S+)/.exec(failedLine)?.[1];
        // What each step and service took, in the apply's own words (names and durations; never a value).
        const printed = said.split("\n").filter(text => /^\s+[✓✗!~]\s|^(Build|Start|Ready in|Pre-deploy)/.test(text)).map(text => text.replace(/\s+/g, " ").trim()).slice(0, 60);
        return status === 0 ? { ok: true, printed } : { ok: false, ...(service ? { service } : {}), lines: watching.failureOf(said).split("\n"), printed };
      });
      queue = done.then(() => undefined);
      return done;
  };
  // Made after the core (its gate reads the core's lock); /state reads it through this.
  let restarts: RestartSupervisor | undefined;
  // The data a sealing take vouches for when its asker names none: the plan's mounted volumes and Docker's own.
  const takeStores = (): string[] => [...new Set(current.plan.services.flatMap(service => service.volumes.flatMap(volume => (volume.hostPath ? [volume.hostPath] : []))))].concat(DOCKER_VOLUMES);
  // The guard, installed and read back now, at this daemon's start: before the core starts, and so before anything
  // is started or carried (decision guard-at-start). The supervisor's gate only reads the answer; /state says it. A guard
  // that could not be installed is asked again by the record itself, and the first that holds releases what was held.
  // For the plan LAST APPLIED, not the one this daemon started with: an attached host added since is let through by an
  // asking made now (the retry, ready's step 2), as it is by the apply that added it, which installs the guard itself.
  const guardNow = guardAtStart(async () => await ensureGuard(resolveAttached(Object.fromEntries(current.plan.attached.map(entry => [entry.name, entry.host])))), { onVerified: () => void restarts?.retry() });
  daemonGuard = guardNow;
  if (guardNow) process.once("exit", () => guardNow.close());
  const core = new WorkspaceCore({
    root: first.evaluated.root,
    stateDir: join(stateDir, "workspace"),
    ...(process.env.RAILWAY_SANDBOX_ID ? { sandbox: { id: process.env.RAILWAY_SANDBOX_ID } } : {}),
    publish: (applied, pending, services) => {
      // For the router's public sites: small files beside its own, read on every response. What is applied, what is
      // on its way, and for each routed service the generation THAT service is at (ahead of `applied` while the rest
      // of a generation is still starting).
      try {
        const dir = join(stateDir, GENERATION_DIR);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "applied"), String(applied));
        for (const route of first.plan.router.routes) writeFileSync(join(dir, serviceGenerationFile(route.upstream)), String(Math.max(applied, services[route.upstream] ?? 0)));
        if (pending) writeFileSync(join(dir, "pending"), String(pending));
        else rmSync(join(dir, "pending"), { force: true });
      } catch {}
    },
    // Unseal: the same apply, told that the data is what it was at the seal (a pre-deploy step that ran on it from
    // the same image is not run again).
    restartServices: () => building({ signal: new AbortController().signal }, { RLOCAL_SAME_DATA: "sealed and unsealed" }),
    build: options => building(options).then(outcome => (outcome.ok && devFailed.clear(), outcome)),
    syncEdit: syncing,
    reloadOnly,
    reloaded,
    // An edit made live with no build runs no `up`: its line in the events file is written here.
    onLive: live => {
      if (live.kind === "sync") stages.emitEditLive(join(stateDir, feed.EVENTS_FILE), live);
    },
    // The plan in use, when an `up` chose it: when it was applied and with what, and how this daemon came by it.
    plan: () => appliedPlan.inUse,
    modes: () => {
      const plan = devPlan();
      const said = modesOf(plan, readDevState(stateDir));
      for (const service of plan.services) {
        const each = said[service.name];
        if (!each) continue;
        // Only what runs here: a service the slice leaves out has no mode.
        if (!appliedKeys.has(service.key)) delete said[service.name];
        // The image as it was pinned when it was built (the plan this daemon loaded names only the moving tag).
        else if (service.build) each.image = recordedImage(service, current.state) ?? each.image;
      }
      for (const [name, failed] of devFailed) if (said[name]) said[name] = { ...said[name]!, failed };
      // What a sync in flight is doing in each service (an install can take seconds: said while it runs).
      for (const each of Object.values(said)) if (syncDoing.has(each.key)) each.doing = syncDoing.get(each.key)!;
      return said;
    },
    // The production gate (decision checks-run-beside-the-dev-servers): the production set of the tree as it is,
    // started beside the dev servers in a project of its own (src/beside.ts). The image is built when it is not
    // of this tree (the daemon's own background build may have made it already). Not in the apply queue: an
    // edit's sync never waits behind it, and an edit that arrives stops it (`signal`).
    promote: async ({ signal }) => {
      const began = Date.now();
      await queue;
      await tidying;
      await besideCleared;
      const plan = devPlan();
      const before = new Map(plan.services.filter(service => service.build).map(service => [service.name, builtImage(service, current.state)?.current === true]));
      const built = signal.aborted ? { ok: false, superseded: true } : await buildProductionImages(plan, current.state, signal);
      const imageOf = (service: LocalService) => (service.build ? (recordedImage(service, current.state) ?? service.image) : undefined);
      const services = Object.fromEntries(plan.services.filter(service => service.build).map(service => [service.name, { image: imageOf(service)!, built: !before.get(service.name) }]));
      if (!built.ok) return { ok: false, ms: Date.now() - began, services, ...(built.superseded ? { superseded: true } : {}), lines: built.lines ?? [] };
      const rendered = renderBeside(plan, stateDir, undefined, imageOf);
      // How long the set may take to come up healthy: the longest start budget of its services. Where a service
      // references one that is off in this slice, a service that needs it never will be: 30 s, then it is said as
      // not healthy and the rest is checked beside it (the whole budget, five minutes and more, was waited before).
      const budget = Math.max(...plan.services.map(service => stages.startBudget(service, { scale: Number(process.env.RLOCAL_START_TIMEOUT_SCALE) || 1 }).seconds * 1000), 60_000);
      const startMs = plan.services.some(service => deadReferences(plan, service.name).length) ? Math.min(budget, DEAD_REFERENCE_START_MS) : budget;
      const up = await besideUp(plan, rendered, besideDeps(stateDir, slug), { signal, startMs });
      mark("beside:up", { ok: up.ok, ms: up.ms, superseded: Boolean(up.superseded) });
      const builtOf = Object.fromEntries(plan.services.filter(service => service.build).map(service => [service.name, builtImage(service, current.state)]));
      besideNow = up.ok || (up.notHealthy && !up.superseded) ? { up, stores: rendered.stores, built: builtOf, images: Object.fromEntries(plan.services.filter(service => service.kind !== "database").map(service => [service.name, imageOf(service) ?? service.image])), routes: plan.router.routes.map(route => ({ service: plan.services.find(service => service.key === route.upstream)?.name ?? route.upstream, host: `${route.host}:${route.listen}`, url: `http://127.0.0.1:${up.ports[route.listen]}` })) } : undefined;
      return { ok: up.ok, ms: Date.now() - began, services, ...(up.superseded ? { superseded: true } : {}), ...(up.service ? { service: up.service } : {}), ...(up.notHealthy && !up.superseded ? { notHealthy: up.notHealthy } : {}), ...(up.ok ? {} : { lines: up.lines ?? [] }), set: { project: up.project, shared: Object.fromEntries(Object.entries(up.stores).map(([name, store]) => [name, store.container])), ...(besideNow ? { routes: besideNow.routes } : {}), preDeploy: up.preDeploy, onlyForTheCheck: Object.keys(up.consumers), notRun: up.cron, freshVolumes: up.freshVolumes, steps: up.steps } };
    },
    beside: {
      down: async () => {
        besideNow = undefined;
        const down = await besideDown(slug, besideDeps(stateDir, slug));
        mark("beside:down", { ok: down.ok, removed: down.removed, ms: down.ms });
      },
      now: async () => (besideNow ? { containers: await workloadIds(besideProject(slug)), stores: Object.fromEntries(Object.entries(besideNow.up.stores).map(([name, store]) => [name, store.id])), images: besideNow.images } : undefined),
      // The set's own containers by Docker's record of each; and each store it shared is still the container it was.
      changed: async (sinceMs, recorded) => {
        const set = await workloadChangedSince(besideProject(slug), sinceMs, undefined, recorded.containers);
        if (set) return set;
        const dev = await containersAsync(slug);
        const other = Object.entries(recorded.stores).find(([, id]) => !dev.some(row => row.id === id && row.state === "running"));
        return other ? `${other[0]}'s container is not the one the check shared` : undefined;
      },
    },
    // The production image of the tree as it is, built and not started: each service in dev mode whose image is
    // not of this tree. Never beside an apply (it waits for the queue and for the last prune), and stopped by the
    // signal. On the build's own CPU weight: the build runs inside the Docker daemon's BuildKit, whose steps this
    // process cannot weight, so what keeps it from costing a dev server its second is when it runs, not how.
    productionBuild: async ({ signal }) => {
      await queue;
      await tidying;
      return signal.aborted ? { ok: false, superseded: true } : buildProductionImages(devPlan(), current.state, signal);
    },
    productionQuiet: () => productionQuiet(process.env, machineFacts()?.cpus || 0),
    imagesOfTree: () => {
      const plan = devPlan();
      const applied = current.state.state.applied as Record<string, { image?: string } | undefined> | undefined;
      return plan.services.flatMap(service => {
        if ((service.kind !== "code" && service.kind !== "function") || !appliedKeys.has(service.key)) return [];
        const probed = applied?.[service.key]?.image ?? service.image;
        const row = imageOfTree({ name: service.name, builds: Boolean(service.build), codeHere: Boolean(service.build || service.fallback || service.prebuilt), named: Boolean(service.prebuilt), inSandbox: Boolean(process.env.RAILWAY_SANDBOX_ID), dev: Boolean(service.dev), record: service.build ? builtImage(service, current.state) : undefined, probed });
        return row ? [{ service: service.name, ok: row.ok, image: row.target, detail: row.detail }] : [];
      });
    },
    // A dev command given for a service, or dev mode forbidden for it: kept in rlocal's own record in the workspace
    // (it is on the disk, so a fork, a save and a resume carry it), then the service is started that way. Tried as
    // a found one is: a command that does not come up healthy falls back, and the answer says so.
    setDev: async asked => {
      const service = current.plan.services.find(candidate => candidate.name === asked.service || candidate.key === asked.service);
      if (!service) return { ok: false, error: `no service named ${asked.service} in this slice` };
      if (!service.build) return { ok: false, error: `${service.name} is not built from this workspace: it runs its image and has no dev mode` };
      if (!asked.command && !asked.forbid && !asked.clear) return { ok: false, error: "say one of: command (the dev command), forbid (run the image as built), clear (back to what rlocal finds)" };
      updateDevState(stateDir, record => {
        if (record.fellBack) delete record.fellBack[service.name];
        if (record.notSeen) delete record.notSeen[service.name];
        // What is tried again is not "given up" until it fails again: the command asked for, or with clear everything found.
        if (record.rejected?.[service.name]) record.rejected[service.name] = asked.clear ? [] : record.rejected[service.name]!.filter(row => row.command !== asked.command);
        if (asked.clear) {
          if (record.set) delete record.set[service.name];
        } else (record.set ??= {})[service.name] = asked.forbid ? { forbid: true, at: new Date().toISOString() } : { command: asked.command!, at: new Date().toISOString() };
      });
      devStamp = -1;
      const generation = await core.beginExternal().catch(() => 0);
      const outcome = await building({ signal: new AbortController().signal }, { RLOCAL_MODE: "dev" });
      if (generation) core.settle(generation, outcome.ok ? { ok: true } : outcome);
      const fell = readDevState(stateDir).fellBack?.[service.name];
      const said = modesOf(devPlan(), readDevState(stateDir))[service.name];
      return { ok: outcome.ok, service: service.name, ...(said ? { mode: said.mode, chosen: said.chosen, ...(said.command ? { command: said.command } : {}), ...(said.found ? { found: said.found } : {}) } : {}), ...(fell ? { fellBack: fell.why } : {}), ...(outcome.ok ? {} : { lines: outcome.lines ?? [] }) };
    },
    // Where a run's command line starts: `sh -c` here, or in a service's container.
    runner: where => {
      if (!where.service) return { argv: ["sh", "-c"] };
      const service = first.plan.services.find(candidate => candidate.name === where.service || candidate.key === where.service);
      return service ? { argv: ["docker", "exec", where.container ?? containerName(first.plan, service.key), "sh", "-c"] } : { error: `no service named ${where.service} in this slice` };
    },
    // Docker's own word for the service's containers: a command runs in a replica that is running, the first by name.
    serviceRunning: async name => {
      const service = first.plan.services.find(candidate => candidate.name === name || candidate.key === name);
      if (!service) return undefined;
      const rows = (await containersAsync(slug)).filter(row => row.service === service.key).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      if (rows.length === 0) return { running: false, why: "it has no container" };
      const up = rows.find(row => row.state === "running");
      return up ? { running: true, container: up.name } : { running: false, why: rows.map(row => `${row.name} is ${row.state}${row.state === "exited" ? `, exit ${row.exitCode}` : ""}`).join("; ") };
    },
    // The commit the workspace was seeded from: the sandbox's own record, written at the seed (src/seed.ts) beside the workspace.
    base: () => {
      try {
        const head = (JSON.parse(readFileSync(join(dirname(first.evaluated.root), ".rlocal", "seed.json"), "utf8")) as { head?: unknown }).head;
        return typeof head === "string" ? head : undefined;
      } catch {
        return undefined;
      }
    },
    // A point in the router's access log: a request to its last site (no route for this host), which logs it.
    mark: (token: string) => {
      const asked = httpRequest({ host: "127.0.0.1", port: first.plan.router.port, path: `${ROUTER_MARK.path}${token}`, headers: { host: "rlocal-mark.invalid" }, timeout: 1000 }, response => void response.resume());
      asked.on("error", () => {});
      asked.on("timeout", () => asked.destroy());
      asked.end();
    },
    // What the last teardown prepare on this disk did (a disk booted from a capture says how its capture was made).
    teardown: () => readTeardown(first.evaluated.root),
    // The seal freezes the workload in place of stopping it (decision seal-freeze-3); RLOCAL_SEAL=stop is the
    // switch back. A store is a database service or rlocal's bucket storage.
    sealKind: () => sealKindOf(process.env),
    // A tmpfs where there is one (a sandbox): not on the disk a copy is taken of, and it outlives the daemon.
    ...(existsSync("/dev/shm") ? { quietDir: join("/dev/shm", `rlocal-${slug}`) } : {}),
    // A service that is not a store and mounts a volume has no durable command: with one in the plan the whole
    // workload is stopped, as under RLOCAL_SEAL=stop, and /state says so (`sealFellBack`).
    freezeServices: () =>
      freezeWorkload(
        slug,
        ROUTER_KEY,
        // By the plan last applied, not the one this daemon started with: a service or a volume added since counts.
        key => key === STORAGE_KEY || current.plan.services.some(service => service.key === key && service.kind === "database"),
        key => current.plan.services.some(service => service.key === key && service.kind !== "database" && service.volumes.length > 0)
      ),
    thawServices: () => thawWorkload(slug, ROUTER_KEY),
    healthBack: () => healthBack(slug, ROUTER_KEY),
    homeFit: () => homeFitWarning(machineFacts()?.memoryMb, undefined, sizeRecord(first.evaluated.root)),
    notStarted: () => restarts?.notStarted() ?? [],
    // A sealing take's manifest and its after-check, run here over the connection the client already holds
    // (decision take-steps-in-the-daemon): the client's own shells (src/sandbox.ts), so the file, the first line,
    // the verdict and the words are what they were through `sandbox exec`. The stores are the asker's, or this
    // plan's mounts and Docker's volumes as the client takes them under a seal.
    ...(process.env.RAILWAY_SANDBOX_ID
      ? {
          writeTake: async take => {
            const file = manifestFile(take.kind === "fork" ? "fork" : "save", take.token);
            // Every sealing take looks for a still disk for TAKE_STILL_S, under a freeze and under a stop alike: the
            // client's shell takes the length as a parameter (src/sandbox.ts says why the shorter look is sound).
            const whole = wholeWriteShell(process.env.RAILWAY_SANDBOX_ID ?? "", take.kind, vouchedFor(slug, take.kind, take.stores ?? takeStores()), 120, file, TAKE_STILL_S);
            return takeWritten(await runTakeShell(whole, 300_000), file, TAKE_STILL_S);
          },
          checkTake: async take => takeChecked(await runTakeShell(wholeAfterShell(slug, vouchedFor(slug, take.kind, take.stores ?? takeStores()), manifestFile(take.kind === "fork" ? "fork" : "save", take.token)), 120_000)),
        }
      : {}),
    // A check is answered from its record only if no workload container died, started or restarted since (the
    // supervisor's own events, and Docker's start and finish times for what happened while no daemon watched) and
    // every one is healthy now (Docker's word, asked each time).
    workloadChanged: async (sinceMs, recorded, probed) => restarts?.changedSince(sinceMs) ?? (await workloadChangedSince(slug, sinceMs, undefined, recorded, probed)),
    healthBehind: names => healthBehind(names),
    // The fallback for a caller's up that never tells: every service of the plan last applied runs (a job on a
    // schedule aside), and each running container's own health command passes when Docker does not yet say healthy.
    servicesUp: async () => {
      const rows = (await containersAsync(slug)).filter(row => row.service !== ROUTER_KEY);
      const wanted = current.plan.services.filter(service => !service.cron).map(service => service.key);
      if (!wanted.length || !wanted.every(key => rows.some(row => row.service === key && row.state === "running"))) return false;
      for (const row of rows.filter(each => each.state === "running" && each.health !== "" && each.health !== "healthy")) if (!(await ownCheckPasses(row.name).catch(() => false))) return false;
      return true;
    },
    workload: async () => await workloadIds(slug),
    // /state's guard sentence is the kernel's table as read when asked, not what this daemon last installed.
    ...(guardNow ? { guard: () => guardNow.said(), guardTable: () => readGuard() } : {}),
    // Ready, step 7, when its caller did not say what the data is: the start's own record, the kind of save the
    // disk came from, and each database's store as the disk holds it now (decision ready-says-data).
    dataOnDisk: () =>
      dataFromDisk({
        ...startRecord(join(stateDir, "workspace")),
        ...(process.env.RAILWAY_SANDBOX_ID ? { sandboxId: process.env.RAILWAY_SANDBOX_ID } : {}),
        ...savedAs(savedManifestFile(first.evaluated.root)),
        stores: first.plan.services
          .filter(service => service.kind === "database")
          .flatMap(service => service.volumes.map(volume => ({ service: service.key, mounted: Boolean(volume.hostPath), holds: storeHolds(volume.hostPath ?? join(DOCKER_VOLUMES, `${slug}_${volume.volume}`, "_data"), !volume.hostPath) }))),
      }),
    // While a build is in hand: the machine's memory as it is now, and the warning said before the build if one was.
    machine: () => {
      const facts = machineFacts();
      return facts ? { ...facts, line: machineLine(facts), ...(fitWarning ? { warning: fitWarning } : {}) } : undefined;
    },
    // Seal: every container of the project but rlocal's own router, stopped with its normal signal and removed.
    stopServices: async () => {
      const stopped = await first.compose.removeAllButAsync(ROUTER_KEY);
      return stopped.ok ? { ok: true } : { ok: false, container: stopped.container ?? "a container", ...(stopped.detail ? { detail: stopped.detail } : {}) };
    },
    // Ready, step 1: whatever workload container the copied disk holds is removed, never started.
    removeContainers: async () => {
      await besideDown(slug, besideDeps(stateDir, slug));
      const left = first.compose.ps().filter(row => row.service !== ROUTER_KEY);
      if (left.length === 0) return { ok: true };
      const ran = spawnSync("docker", ["rm", "--force", ...left.map(row => row.id)], { encoding: "utf8" });
      return ran.status === 0 ? { ok: true } : { ok: false, detail: (ran.stderr ?? "").trim().split("\n").pop() ?? "docker rm failed" };
    },
    // Lifetime (design 4.6): the linger comes from the idle timeout the sandbox was created with; whether the counted
    // session is running is said in /state, so a client that finds it ended starts it again with its next call.
    idleTimeoutMinutes: () => Number(process.env.RLOCAL_IDLE_MINUTES) || seedIdleMinutes(first.evaluated.root),
    services: () => current.plan.router.routes.map(route => route.upstream),
    ...(process.env.RAILWAY_SANDBOX_ID ? { session: () => (aliveRunning(stateDir) ? { running: true } : { running: false, ...(aliveEnded(stateDir) ? { ended: aliveEnded(stateDir)! } : {}) }) } : {}),
    // Ready, step 8: a project planned with an environment has that environment's facts (its variables) at hand. As
    // built, a client hands them over with the `rlocal up` that precedes this daemon (src/sandbox.ts) and they are kept
    // in the project's state (docs/ARCHITECTURE.md R7), so a copy of the disk holds them; without them the procedure
    // waits here, `preparing`, and is asked again.
    haveVariables: () => !first.state.state.environment || existsSync(join(stateDir, SNAPSHOT_FILE)),
    // Ready, step 2: the guard, installed and read back from the kernel (src/isolation.ts).
    installGuard: async () => {
      try {
        const asking = async () => await ensureGuard(resolveAttached(Object.fromEntries(current.plan.attached.map(entry => [entry.name, entry.host]))));
        const guard = guardNow ? await guardNow.again(asking) : await asking();
        return guard.state === "open" ? { ok: false, detail: guard.detail } : { ok: true, detail: guard.detail };
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : String(error) };
      }
    },
    // Whether a change can change what runs: the follower's own rule (src/sync.ts), a service's source or anything
    // beside the project's definition. A definition at the root of the tree has everything beside it: always yes.
    affects: paths => {
      const iac = definitionDir();
      if (iac === undefined) return true;
      return affectsStack(classifyPaths(paths, { iac, contexts: watching.contextsOf(first.evaluated.root, current.plan.services) }));
    },
    // Which services are built from a directory that holds one of these paths (what the build then leaves out, such
    // as a file `.dockerignore` names, is decided by the build itself: src/build.ts).
    // The contexts are those of the plan as last applied (`current`), not of the plan this daemon started with; and a
    // change to the definition itself rebuilds every service, for which contexts it gives is not known until it is
    // evaluated (src/watch.ts `rebuiltBy`).
    rebuilds: paths => watching.rebuiltBy(paths, { iac: definitionDir() ?? ".", contexts: watching.contextsOf(first.evaluated.root, current.plan.services), all: current.plan.router.routes.map(route => route.upstream) }),
    check: async asked => {
      // With the production set up beside the dev servers, it is what is probed: its containers and network, its
      // router's loopback ports, and the stores it shares (joined again first if one's container is another now).
      // Asked for some groups only (a set that could not be started): what is running is probed, for those groups.
      const set = asked?.groups ? undefined : besideNow;
      const deps = besideDeps(stateDir, slug);
      if (set) {
        const joined = await joinStores(slug, set.stores, set.up.network, deps);
        if (!joined.ok) return { passed: 0, failed: 1, failures: [`the production set lost a store it shares with the dev servers: ${joined.lines.join("; ")}`] };
        set.up.stores = joined.stores;
      }
      const results = await check(await load(flags), set ? { on: await besideCheckOn(slug, set.up, deps) } : asked?.groups ? { groups: asked.groups as Array<CheckResult["group"]> } : {});
      // Of what code: each service's image must be the one built from the workspace as it is, or the check fails
      // (decided 2026-12-07 after a check passed on the image an environment deployed while the workspace held a
      // commit that could not build). With a production set: its images against the build records read when it was
      // started. Without one: what is applied against the records as they are now.
      if (!asked?.groups) {
        const plan = devPlan();
        const applied = current.state.state.applied as Record<string, { image?: string } | undefined> | undefined;
        for (const service of plan.services) {
          if (service.kind !== "code" && service.kind !== "function") continue;
          const row = imageOfTree({ name: service.name, builds: Boolean(service.build), codeHere: Boolean(service.build || service.fallback || service.prebuilt), named: Boolean(service.prebuilt), inSandbox: Boolean(process.env.RAILWAY_SANDBOX_ID), record: service.build ? (set ? set.built?.[service.name] : builtImage(service, current.state)) : undefined, probed: set ? set.images[service.name] : (applied?.[service.key]?.image ?? service.image) });
          if (row) results.push({ group: "Health", ok: row.ok, subject: service.name, what: "image", target: row.target, detail: row.detail });
        }
      }
      // A service that only consumes ran beside the dev one for the probes only: ended before anything is recorded.
      if (set) set.consumersRan ??= (await endConsumers(set.up, deps)).ran;
      const production = set ? { production: { project: set.up.project, said: besideSaid(set.up, set.consumersRan), routes: set.routes } } : {};
      const failures = results.filter(result => !result.ok).map(result => `${result.group}: ${result.subject} ${result.what} -> ${result.target}: ${result.detail}`);
      // Each check as `rlocal check` prints it (group, what was asked of what, pass or fail, what was seen), so a
      // caller on the laptop builds its per-probe view from the daemon's own check instead of running a second one.
      return { passed: results.length - failures.length, failed: failures.length, ...(failures.length ? { failures } : {}), results: checkRows(results), ...production };
    },
  });
  // A production set a daemon before this one left (or one that came with a copied disk) is of nothing this daemon knows.
  besideCleared = besideDown(slug, besideDeps(stateDir, slug)).then(() => undefined, () => undefined);

  const startedAt = new Date().toISOString();
  const server = createServer((request, response) => {
    // Who this is: what a starting daemon (or anyone) believes a record on, in place of "its pid exists".
    if (request.method === "POST" && request.url === "/identity") {
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      return void response.end(JSON.stringify({ pid: process.pid, stamp, sandbox: process.env.RAILWAY_SANDBOX_ID ?? "", startedAt }));
    }
    // An `up` has applied a plan: this daemon's is replaced by it, so that an edit is classified against what runs.
    // Said in /state (`plan`). Answered at once, never from behind the queue: the `up` that asks still holds the apply
    // lock, which an apply of this daemon's own, ahead in the queue, is waiting for (found live: the up never ended).
    // An apply of this daemon's that was under way puts its own plan back when it ends, so the plan is taken once
    // more after whatever the queue holds (src/applied-plan.ts `handOver`).
    if (request.method === "POST" && request.url === "/plan") {
      request.resume();
      const take = async (): Promise<void> => {
        const loaded = await appliedPlan.adopt();
        flags = appliedPlan.flags;
        if (loaded.plan.slug === slug) current = loaded;
        devStamp = -1;
        forgetDevContainers?.();
        // A production set that is up is of the plan before (its slice, its stores): the next check starts one of this plan.
        core.planChanged();
      };
      const handed = handOver(take, queue);
      queue = handed.queue;
      void handed.answered.then(
        () => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ ok: true, plan: appliedPlan.inUse ?? null }));
        },
        error => {
          response.writeHead(500, { "content-type": "application/json" });
          response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
        },
      );
      return;
    }
    // A workspace route, or a relay attaching (src/workspace-server.ts).
    if (request.method === "POST" && request.url && request.url !== "/apply") return answerHttp(core, request, response);
    if (request.method !== "POST" || request.url !== "/apply") {
      response.writeHead(404).end();
      return;
    }
    let body = "";
    request.on("data", chunk => (body += chunk));
    request.on("end", () => {
      // rlocal itself changed under this process: whoever asked runs the new code, and starts its server.
      if (sourceStamp() !== stamp || !mine()) {
        response.writeHead(409).end();
        return void setImmediate(() => leave());
      }
      let env: Record<string, string> = {};
      let asked: { args?: string[]; instance?: string; env?: Record<string, string> } = {};
      try {
        asked = JSON.parse(body || "{}") as typeof asked;
        env = asked.env ?? {};
      } catch {}
      // An apply with other arguments than this server's is not this server's to run.
      let same = false;
      try {
        same = JSON.stringify(reapplyArgs(parse(["up", ...(asked.args ?? [])]).flags)) === JSON.stringify(reapplyArgs(started)) && (asked.instance ?? "") === (started.instance ?? "");
      } catch {}
      if (!same) {
        response.writeHead(412).end();
        return;
      }
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.flushHeaders();
      // Nothing is applied under a seal or a close, whoever asks.
      if (core.lock === "sealing" || core.lock === "sealed" || core.lock === "closing") return void response.end(`  the workspace is ${core.lock}: nothing is applied until it is open again\n${EXIT_MARK}1\n`);
      busy += 1;
      queue = queue.then(async () => {
        // What this apply is of: the generation current when it starts. How it ends is what `applied` goes by.
        const generation = await core.beginExternal().catch(() => 0);
        const status = await applyOnce(env, text => void response.write(text)).finally(() => (busy -= 1));
        if (generation) core.settle(generation, status === 0 ? { ok: true } : { ok: false });
        response.end(`\n${EXIT_MARK}${status}\n`);
        if (status === watching.NOT_RUNNING_EXIT) setImmediate(() => leave());
      });
    });
  });
  // Another daemon has this project. One like this one (same code, same mode, same arguments): this one is not needed.
  // One from other code or another mode is replaced: it is told to go and waited for BEFORE this one listens, because
  // a daemon that leaves removes the socket's path, which would otherwise be this one's. (Found live: a re-up after
  // rlocal's own code changed started the new daemon while the old one had not yet noticed; the new one left, the old
  // one left 15 s later, and the sandbox had none.)
  // A record is believed only if something ANSWERS on its socket as the daemon it names (`/identity`): a pid does not
  // identify a process across a boot or a copy, and the socket's file is copied with the disk. (Found live: in a
  // fork, the base's record named pid 201; on the fresh boot pid 201 was this sandbox's own counted session, whose
  // command line is a daemon's; the copied socket file existed; every daemon started there took the record for a
  // live daemon like itself and left, for ever.) A record of another sandbox or of before this boot is stale at
  // once: nothing is asked or signalled, and it is replaced. Otherwise the daemon it names is asked, for a short
  // bound if it may still be starting; one like this one that answers makes this one unneeded; anything else is
  // replaced, and told to go first if its process really is a daemon. This start never waits without a bound.
  const here = process.env.RAILWAY_SANDBOX_ID ?? "";
  const startingFile = join(stateDir, "daemon.starting.json");
  const say = (waits: string): void => {
    try {
      writeFileSync(startingFile, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString(), waits })}\n`);
    } catch {}
  };
  const decided = await startDecision(readServer(stateDir), { pid: process.pid, stamp, sandbox: here, mode: SERVER_MODE, args: reapplyArgs(started), instance: started.instance ?? "" }, { alive: pidAlive, isDaemon, said: say });
  if (decided.action === "leave") {
    rmSync(startingFile, { force: true });
    leave();
  }
  if (decided.signal) {
    say(`telling the daemon recorded as process ${decided.signal} to go (${decided.why}), for ten seconds at most`);
    try {
      process.kill(decided.signal, "SIGTERM");
    } catch {}
    for (let waited = 0; pidAlive(decided.signal) && waited < 10_000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
    if (pidAlive(decided.signal)) {
      try {
        process.kill(decided.signal, "SIGKILL");
      } catch {}
    }
  }
  // Then the lock (src/apply-client.ts `takeDaemonLock`): this daemon watches the workspace and serves it only as its
  // one holder. A daemon like this one that holds it already makes this one unneeded, whatever the record said.
  const took = await takeDaemonLock(lockFile, { pid: process.pid, stamp, sandbox: here, startedAt: new Date().toISOString() }, { alive: pidAlive, isDaemon, said: say });
  rmSync(startingFile, { force: true });
  if (!took.held) {
    process.stderr.write(`rlocal daemon ${process.pid}: not started: ${took.why}\n`);
    process.exit(0);
  }
  locked = true;
  // Whoever holds the workspace must come to listen: a holder that cannot be reached would keep every other daemon
  // out for as long as it lived. (Found live: a daemon that never listened stayed a quarter of an hour.)
  const mustListen = setTimeout(() => {
    process.stderr.write(`rlocal daemon ${process.pid}: holds the workspace and did not come to listen in ${DAEMON_LISTEN_MS / 1000} s: leaving\n`);
    leave(1);
  }, DAEMON_LISTEN_MS);
  core.start();
  // In a sandbox, the platform runs /etc/sandbox/pre-teardown before it captures a disk it is about to delete: the
  // daemon is what has work to lose, so the daemon puts the file there (src/teardown.ts). A copy of the disk carries it.
  // Its last step writes the manifest a save writes (the client's shell, src/sandbox.ts), of this sandbox, its workspace
  // and its stores (the mounted volumes and Docker's own): by then the prepare has removed every workload container.
  if (process.env.RAILWAY_SANDBOX_ID) {
    const mounts = [...new Set(first.plan.services.flatMap(service => service.volumes.flatMap(volume => (volume.hostPath ? [volume.hostPath] : []))))];
    // The capture's manifest is this take's own file (decision one-manifest-per-take), written by the client's own
    // shell for a manifest. A resume reads it by that name (src/sandbox.ts `captureCheckShell`); nothing is left at
    // the old path.
    const own = captureManifestFile(first.evaluated.root, process.env.RAILWAY_SANDBOX_ID);
    installTeardownPrepare(first.evaluated.root, undefined, `${wholeWriteShell(process.env.RAILWAY_SANDBOX_ID, "capture", vouchedFor(slug, "capture", [...mounts, DOCKER_VOLUMES]), 10, own)}\n`);
  }
  // On the workspace path Docker restarts no workload container by itself: this process applies each service's policy,
  // and never while the workspace is sealed, preparing or closing. A service that died while no daemon ran is started now.
  {
    // Nor in a boot whose guard this daemon has not itself installed and read back (at its start, above; the gate
    // only reads that answer): a disk that came from elsewhere
    // can come up open (a save that wrote no manifest), and what it carries must not run on the environment's
    // network unguarded (decision copy-always-preparing). The lock is read last: it can change while the guard is asked.
    const supervisor = new RestartSupervisor(slug, async () => {
      if (core.lock !== "open" || busy !== 0) return false;
      const said = guardNow ? await guardNow.gate() : true;
      return said === true ? core.lock === "open" && busy === 0 : said;
    }, { heldFile: join(stateDir, "workspace", "not-started.json"), owner: process.env.RAILWAY_SANDBOX_ID ?? "" });
    restarts = supervisor;
    void supervisor.reconcile();
    process.once("exit", () => supervisor.close());
  }
  onServiceReady = key => core.serviceReady(key);
  // The router's access log, read as it is written: which service answered what (src/compose.ts `parseRouterLog`).
  {
    const routes = new Map<string, { service: string; local: boolean }>();
    for (const route of first.plan.router.routes) for (const scope of ["local", "public"] as const) routes.set(routerLogName(scope, route.upstream), { service: route.upstream, local: scope === "local" });
    const stop = followLogs(containerName(first.plan, ROUTER_KEY), line => {
      const entry = parseRouterLog(line);
      if (!entry) return;
      if (entry.logger === ROUTER_MARK.logger) return void (entry.path.startsWith(ROUTER_MARK.path) && core.observe({ mark: entry.path.slice(ROUTER_MARK.path.length) }));
      const route = routes.get(entry.logger);
      if (route) core.observe({ ...route, arrived: entry.arrived, answered: entry.answered, method: entry.method, path: entry.path, status: entry.status, ...(entry.generation !== undefined ? { generation: entry.generation } : {}), ...(entry.refused ? { refused: true } : {}), ...(entry.held !== undefined ? { held: entry.held } : {}), ...(entry.pending !== undefined ? { pending: entry.pending } : {}), ...(entry.daemonGone ? { daemonGone: true } : {}) });
    });
    process.once("exit", stop);
  }
  // The router's question, and nothing else, on a port the router's container can reach: "may a request to this
  // service pass now". It answers with the generation that is live, after holding while one is pending. No route that
  // reads or changes anything is served here.
  {
    const port = await ensureHoldPort(stateDir);
    const holder = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://rlocal");
      if (request.method !== "GET" || url.pathname !== "/hold") return void response.writeHead(404).end();
      void core.hold(url.searchParams.get("service") ?? "", { wait: request.headers["x-rlocal-wait"] !== "0", public: url.searchParams.get("public") === "1" }).then(answer => {
        response.writeHead(answer.status, answer.headers);
        response.end(answer.body);
      });
    });
    holder.on("error", () => {});
    holder.listen(port, "0.0.0.0");
  }
  // The path is unlinked whatever it was: a copied disk's file, or a daemon's that is gone.
  rmSync(socket, { force: true });
  // A daemon that cannot listen is no daemon: it leaves, and never goes on watching the workspace unreachable.
  // (Found live: one that did not listen stayed for a quarter of an hour, making every edit live a second time.)
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  }).catch(error => {
    process.stderr.write(`rlocal daemon ${process.pid}: could not listen on its socket (${error instanceof Error ? error.message : String(error)}): leaving\n`);
    leave(1);
  });
  listening = true;
  clearTimeout(mustListen);
  chmodSync(socket, 0o600);
  if (!flags.durable && first.compose.ps().length === 0) leave();
  const record: ServerRecord = { pid: process.pid, socket, stamp, startedAt, args: reapplyArgs(flags), instance: flags.instance ?? "", mode: SERVER_MODE, sandbox: here };
  writeFileSync(`${recordFile}.tmp-${process.pid}`, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${recordFile}.tmp-${process.pid}`, recordFile);

  // The hosts of this sandbox (src/hosts.ts): a known host's server is found among the processes and registered with
  // no `/host` from anyone, and a host settled on this copy is put back when its own recovery has run.
  if (process.env.RAILWAY_SANDBOX_ID) {
    const tend = hostTender(join(stateDir, "workspace"), process.env.RAILWAY_SANDBOX_ID, { register: (pid, providers) => void core.setHost(pid, providers), registered: () => core.host()?.pid });
    setInterval(() => {
      try {
        tend(processTable());
      } catch {}
    }, 5000).unref();
  }
  // The server goes when what it serves is gone, or when another has taken its place.
  let gone = 0;
  let replacedAt = 0;
  let seenRunning = false;
  let ticks = 0;
  const bornAt = Date.now();
  setInterval(async () => {
    // Never in the middle of an apply: whoever asked is owed its answer.
    // Another holds the workspace or is the one recorded: this one goes at this tick, and does not wait for an apply
    // of its own to end (two daemons applying is the harm; whoever asked this one is answered by the exit).
    const holder = readDaemonLock(lockFile);
    if ((holder && holder.pid !== process.pid) || (existsSync(recordFile) && !mine())) leave();
    if (busy) return;
    if (!existsSync(stateDir) || !mine()) leave();
    // rlocal's own code changed: a daemon from the new code takes this one's place, started HERE, because on this
    // machine nothing else would start one until the next `rlocal up` (in a sandbox `rlocal alive` would, half a
    // minute later). The new one tells this one to go and waits for it before it listens; until it does, this one
    // serves. (Found in a real thread: two quiet minutes, a file of rlocal's saved, and no daemon for the next tool.)
    if (sourceStamp() !== stamp) {
      // Not while a seal is being carried out: whoever asked for it is owed "sealed" or "not sealed" by the daemon
      // that began it. (Sealed, or anything else: the successor reads the lock from disk before it listens.)
      if (core.lock === "sealing") return;
      if (Date.now() - replacedAt > 60_000) {
        replacedAt = Date.now();
        try {
          spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", fileURLToPath(import.meta.url), ...process.argv.slice(2)], { cwd: flags.cwd, detached: true, stdio: "ignore", env: process.env }).unref();
        } catch {}
      }
      return;
    }
    // Its socket's path is gone (something removed it): nobody can reach this daemon, so it makes room for one they can.
    if (!existsSync(socket)) leave(1);
    // A durable daemon whose project runs asks Docker one tick in four (once a minute): each asking is a process, and
    // on a sandbox at rest nothing else of the daemon's starts one.
    if (flags.durable && seenRunning && ticks++ % 4 !== 0) return;
    const rows = await docker(["ps", "-aq", "--filter", `label=com.docker.compose.project=${slug}`]);
    const none = rows.status === 0 && rows.stdout.trim() === "";
    // An apply that began while Docker was asked: this look is not acted on.
    if (busy) return;
    if (!none) seenRunning = true;
    // A durable daemon may be started before the project is brought up: it waits for it (half an hour at most).
    if (flags.durable && !seenRunning && Date.now() - bornAt < 30 * 60_000) return;
    gone = none ? gone + 1 : 0;
    if (gone >= 2) leave();
  }, 15_000);
  await new Promise<never>(() => {});
}

/**
 * A caller's own `up` in a sandbox tells the daemon how it ended (decision not-ready-until-the-callers-up-ends): a
 * daemon whose ready procedure left the services to this `up` says "not ready" until it hears. Best effort, bounded:
 * a daemon that is not there, or is not waiting, changes nothing; the daemon's own fallback covers an `up` that
 * could not tell.
 */
async function tellStarted(root: string, ok: boolean, reason?: string): Promise<void> {
  if (!process.env.RAILWAY_SANDBOX_ID) return;
  try {
    const stateDir = serverStateDir(root) ?? join(root, ".railway", "local");
    await Promise.race([requestServer(stateDir, "/started", { ok, ...(reason ? { reason: reason.split("\n")[0]!.slice(0, 300) } : {}) }), new Promise(resolve => setTimeout(resolve, 5000).unref())]);
    mark("up:told-daemon", { ok });
  } catch {}
}

async function upOnce(flags: Flags, served = false): Promise<Loaded | undefined> {
  stages.openEvents(flags.events ?? process.env.RLOCAL_EVENTS);
  const began = performance.now();
  mark("up:start", { reapply: Boolean(flags.reapply), served, ...(served ? {} : { sinceProcessStartMs: Math.round(began) }) });
  // The machine's pace at the up's start and end (src/build.ts `paceMs`; decision host-pace): about 20 ms each.
  mark("up:pace", { at: "start", ...paceMs() });
  if (!served) process.once("exit", code => (mark("up:pace", { at: "end", ...paceMs() }), mark("up:exit", { code })));
  // The moment the change is live (every wave settled): the events and the state feed say so before any housekeeping.
  let announced = false;
  const live = (settled: Loaded, containers?: Container[]) => {
    announced = true;
    stages.emit({ stage: "up-end", ok: true, ms: Math.round(performance.now() - began) });
    mark("up:applied", { ok: true });
    feed.publish(settled, { phase: "up", ...(containers ? { containers } : {}) });
    mark("up:feed-published");
  };
  // Not the daemon's own apply and not the daemon itself: a client's `up`, which says how it ended.
  const callers = !served && !flags.serve;
  const loaded = await apply(flags, Boolean(flags.reapply), live, served).catch(async error => {
    stages.emit({ stage: "up-end", ok: false, ms: Math.round(performance.now() - began), error: error instanceof Error ? error.message : String(error) });
    if (error instanceof watching.NotRunning) {
      out(error.message);
      process.exitCode = watching.NOT_RUNNING_EXIT;
      return error;
    }
    if (error instanceof Superseded) {
      out(`  ${c.dim("abandoned for a newer generation before anything was replaced")}`);
      process.exitCode = SUPERSEDED_EXIT;
      return error;
    }
    if (callers) await tellStarted(flags.cwd ?? process.cwd(), false, error instanceof Error ? error.message : String(error));
    throw error;
  });
  if (loaded instanceof watching.NotRunning || loaded instanceof Superseded) return undefined;
  if (loaded) onApplied?.(loaded);
  if (callers) await tellStarted(loaded ? loaded.evaluated.root : (flags.cwd ?? process.cwd()), Boolean(loaded), loaded ? undefined : "its services did not all come up: its own output says which");
  if (!announced) {
    stages.emit({ stage: "up-end", ok: Boolean(loaded), ms: Math.round(performance.now() - began) });
    mark("up:applied", { ok: Boolean(loaded) });
    feed.phase(loaded ? "up" : "failed");
    mark("up:feed-published");
  }
  if (!loaded) {
    process.exitCode = 1;
    // Why it failed is printed and the feed says so: whoever follows may call it failed now. The rest is housekeeping.
    if (flags.reapply) {
      out(`  ${watching.failedLine()}`);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    // The router, started first, is still up to show the failure to whatever is watching: say so.
    const failed = await load(flags);
    feed.publishChanges(failed);
    const alone = feed.routerAlone(failed);
    if (alone) out(c.dim(`\n  ${alone[1]}`));
    return undefined;
  }
  return loaded;
}

let pluginsChecked = false;
/** The warning said before the build in hand, while it is in hand (a daemon reports it in /state). */
/** The line of `docker compose up`'s output that says why it failed. */
const composeSaid = (output: string): string => output.trim().split("\n").filter(line => /error|failed|denied|not found|already/i.test(line)).pop() ?? output.trim().split("\n").pop() ?? "";

let fitWarning: string | undefined;

/** How long a production set waits to be healthy when its plan holds a reference that does not resolve (a service off in this slice); and for how long a bring-up lets such a service answer its health request with a failure before the start is called failed. */
const DEAD_REFERENCE_START_MS = 30_000;

/** What an apply ends with when it was abandoned, during its builds, for a newer generation: nothing was replaced. */
const SUPERSEDED_EXIT = 77;
class Superseded extends Error {}

/** True when every one of these images is on this machine (one `docker image inspect`). */
async function imagesPresent(images: string[]): Promise<boolean> {
  const wanted = [...new Set(images)];
  return wanted.length === 0 || (await docker(["image", "inspect", "--format", "{{.Id}}", ...wanted])).status === 0;
}

// One pass of evaluate -> plan -> build -> compose up. `quiet` is the watch
// form: it prints only what changed.
/** The last apply's image prune, in this process: the next apply's build waits for it (see `tidy` in `apply`). */
let tidying: Promise<void> = Promise.resolve();

async function apply(flags: Flags, quiet: boolean, live?: (loaded: Loaded, containers?: Container[]) => void, served = false): Promise<Loaded | undefined> {
  await tidying;
  const started = performance.now();
  // Once per process: the apply server has looked already.
  // A copy of a machine where this slice was up (a fork: RLOCAL_COPY_OF names its source) has that machine's plugins.
  const copyOf = process.env.RLOCAL_COPY_OF || undefined;
  // Asked without holding this process (the daemon's first apply: two version calls, 370 ms of a one-CPU sandbox
  // with every edit waiting behind them). Only when one is missing is the installer called; it asks again by itself.
  const pluginsThere = pluginsChecked || copyOf || (await Promise.all([docker(["compose", "version"]), docker(["buildx", "version"])])).every(ran => ran.status === 0);
  const plugins = pluginsThere ? [] : await ensureDockerPlugins();
  pluginsChecked = true;
  mark("up:docker-plugins", { installed: plugins.length });
  if (plugins.length && !quiet) out(c.dim(`Installed Docker plugins this machine was missing: ${plugins.join(", ")}`));
  const loaded = await load({ ...flags, retryImages: true, refresh: !flags.reapply });
  mark("up:loaded");
  const { plan, state, compose } = loaded;
  // Dev mode (decisions edits-reach-a-dev-server, dev-command-is-found-not-asked): how an edit reaches each service
  // is decided here, from rlocal's own record and the source, with what the last build recorded of each image.
  // Decided again after the builds, when every image's working directory is known.
  const devMode = applyMode(process.env, true, state.state.applied);
  // The platform's rules are launch's (decision detection-is-launch): in a sandbox its pinned binary is fetched on
  // first use. Failing that there is no second rule set, and each service's `chosen` says why.
  if (devMode === "dev") {
    await ensureLaunchHere();
    mark("up:launch-ready");
  }
  annotateDev(plan, state.dir, devMode, service => imageFacts(service, state));
  // A sealed workspace has its services stopped on purpose (a fork or a save is being taken of the disk), and the
  // seal is on disk so that it outlives the daemon. An `up` from outside the daemon would start the workload under
  // it and leave the lock saying "sealed": refused, in words. (The daemon's own start after an unseal is `served`.)
  if (!served) {
    const held = lockOnDisk(join(state.dir, "workspace"), process.env.RAILWAY_SANDBOX_ID ?? "");
    if (held) throw new Error(held.lock === "closing" ? "this workspace is being destroyed: nothing is started in it." : `this workspace is ${held.lock}${held.at ? ` (since ${held.at})` : ""}: its services are stopped on purpose while a fork or a save is taken, and rlocal up does not lift a seal. Whoever sealed it unseals it when it is done. If that client is gone, \`rlocal down\` and then \`rlocal up\` start it afresh and end the seal.`);
  }
  // The follower's apply is for a project that is running: after `down` there is nothing to re-apply to.
  // One look at Docker serves everything up to the builds: this check, the feed's first document, the router's early start.
  const atStart = await compose.psAsync();
  // Not for the daemon's own start after a seal (RLOCAL_SAME_DATA): a seal removes every workload container on
  // purpose, and that start is what brings them back. (Found live: a base whose listing came back empty then was
  // told "not running here any more", and stayed down after every fork until a file was edited.)
  if (flags.reapply && atStart.length === 0 && !(served && process.env.RLOCAL_SAME_DATA)) throw new watching.NotRunning(plan.project);
  // With no --events, the events go where the state feed reads them (src/state-feed.ts).
  stages.openEvents(feed.eventsFile(state.dir));
  stages.beginRun(plan, feed.secretsOf(plan, state.state.secrets));
  mark("up:run-begun");
  feed.begin(loaded, atStart);
  mark("up:feed-begun");
  const section = (text: string) => {
    if (!quiet) heading(text);
  };
  if (!quiet) {
    banner(loaded);
    heading("Plan");
    out(resourceTable(plan));
  }

  // A plan that could only fail (mounted data nobody has the credentials of) is refused here, next to the reason.
  if (plan.blocked?.length) throw new Error(plan.blocked.map(note => `${note.subject}: ${note.message}`).join("\n"));

  // In a sandbox: before anything is built or started, this machine is taken off the environment's services
  // (src/isolation.ts). Throws when it cannot be; says so when it was asked not to, or to let named services through.
  // In a daemon what it finds is also written to the daemon's guard record (`guardAtStart`): no handlers anywhere else.
  const guard = await ensureGuard(resolveAttached(Object.fromEntries(plan.attached.map(entry => [entry.name, entry.host])))).then(daemonGuard?.took, daemonGuard?.failed);
  mark("up:isolation-guard", { state: guard.state });
  if (guard.state === "on" && !quiet) out(`  ${guard.attached.length ? sym.warn : sym.ok}  ${c.bold("isolation")}  ${guard.attached.length ? c.red(`ATTACHED to the environment's real ${guard.attached.join(", ")}; every other service of the environment is unreachable from here`) : c.dim("the environment's services are unreachable from this sandbox: its private names do not resolve, its addresses refuse connections")}`);
  if (guard.state === "open") out(`  ${sym.warn}  ${c.bold("isolation")}  ${c.red(`OFF. ${guard.detail}. Writes from here can reach production.`)}`);

  // A database whose password was generated just now, but whose data volume
  // already exists, was initialised with a password this state no longer
  // holds. Starting it would fail on authentication, far from the cause.
  for (const service of plan.services) {
    if (service.kind !== "database" || !state.generated.some(key => key.startsWith(`${service.name}.`))) continue;
    const orphaned = service.volumes.find(volume => spawnSync("docker", ["volume", "inspect", `${plan.slug}_${volume.volume}`], { stdio: "ignore" }).status === 0);
    if (orphaned) {
      throw new Error(
        `${service.name} has data from an earlier run (volume ${plan.slug}_${orphaned.volume}), but the password generated for it is gone: .railway/local/state.json was deleted or replaced. Restore that file, or start over with rlocal down --volumes.`,
      );
    }
  }

  // The router serves the state feed: start it before the builds, so a page watching this stack sees them.
  // Only now, once nothing above has refused the plan: an `up` that refuses starts nothing.
  const feedServed = feed.serveEarly(loaded, renderSite(plan), atStart);

  const hadApplied = Boolean(state.state.applied);
  const print = progress(plan);
  const line: ReturnType<typeof progress> = (symbol, name, detail, tail = "") => {
    if (quiet && /unchanged|no change/.test(tail)) return;
    print(symbol, name, detail, tail);
  };

  // Services that run what their environment already built: prove each image can be had here, or say why not (src/images.ts).
  // In a copy they are on the disk already: one look says so, and only if one is missing are they proven the long way.
  // So does a re-apply: the stack is up on them.
  const deployedHere = Boolean(copyOf || flags.reapply) && (await imagesPresent(plan.services.filter(service => !service.build).map(service => service.image)));
  if (!deployedHere && !(await reportDeployed(loaded, line, section))) return undefined;
  mark("up:deployed-images-checked", { copy: deployedHere });

  // Build every code service in parallel.
  const toBuild = plan.services.filter(service => service.build);
  if (toBuild.length) {
    section("Build");
    const railpack = toBuild.some(service => service.build!.builder === "railpack") ? await ensureRailpack() : undefined;
    mark("up:builder-ready", { railpack: Boolean(railpack) });
    // Nothing the build reads has changed since its image was built (src/build.ts): no build.
    const kept = new Map<string, Awaited<ReturnType<typeof reuseBuild>>>();
    // A service whose source is mounted keeps its image until something that forces a build changes.
    await Promise.all(toBuild.map(async service => void kept.set(service.key, await reuseBuild(service, state, { dev: Boolean(service.dev) }))));
    // A build is due. Said BEFORE it starts when it may not fit: a small machine with services already running
    // (src/build.ts `buildFitWarning`). Never a refusal.
    fitWarning = undefined;
    if (toBuild.some(service => !kept.get(service.key))) {
      const machine = machineFacts();
      if (machine && machine.memoryMb < SMALL_MACHINE_MB) {
        const running = new Set((await containersAsync(plan.slug)).filter(row => row.state === "running" && row.service !== ROUTER_KEY).map(row => row.service)).size;
        // An agent's host registered in this machine (the daemon's record of it): the floor is higher.
        fitWarning = buildFitWarning(machine.memoryMb, running, undefined, existsSync(join(state.dir, "workspace", "host.json")), sizeRecord(plan.root));
        if (fitWarning) out(`  ${sym.warn}  ${c.bold("memory")}  ${fitWarning}`);
      }
    }
    const results = await Promise.all(
      toBuild.map(async service => {
        const reused = kept.get(service.key);
        if (reused) {
          stages.emit({ stage: "built", service: service.name, kind: service.kind, builder: service.build!.builder, ms: Math.round(reused.ms), cached: !reused.restamped, skipped: true, ...(reused.restamped ? { restamped: "start command" } : {}), image: reused.image });
          line(sym.ok, service.name, service.build!.builder, c.dim(reused.restamped ? `new start command, not rebuilt, ${duration(reused.ms)}` : `no change, not rebuilt, ${duration(reused.ms)}`));
          return reused;
        }
        stages.emit({ stage: "building", service: service.name, kind: service.kind, builder: service.build!.builder });
        const result = await buildService(service, state, railpack, { pinFrontend: Boolean(flags.reapply), ...(flags.abort ? { abort: flags.abort } : {}) });
        stages.emit({ stage: result.ok ? "built" : "build-failed", service: service.name, kind: service.kind, builder: service.build!.builder, ms: Math.round(result.ms), cached: Boolean(result.cached), ...(result.ok ? { image: result.image } : { lastLines: tail(result.log, 25).split("\n") }) });
        const label = [service.build!.builder, result.provider && result.provider !== service.build!.builder ? c.dim(result.provider) : undefined].filter(Boolean).join(c.dim(" · "));
        line(result.ok ? sym.ok : sym.fail, service.name, label, c.dim(result.cached ? `no change, ${duration(result.ms)}` : `built in ${duration(result.ms)}`));
        return result;
      }),
    );
    fitWarning = undefined;
    // The last point at which stopping is safe: the builds are over (or were stopped) and nothing has been replaced.
    if (flags.abort?.aborted) throw new Superseded("superseded");
    const failed = results.filter(result => !result.ok);
    if (failed.length) {
      for (const result of failed) {
        out();
        out(c.red(`Build failed: ${result.key}`) + c.dim(`  (${relative(process.cwd(), result.log)})`));
        out(tail(result.log, 25).split("\n").map(line => `  ${c.dim(line)}`).join("\n"));
      }
      return undefined;
    }
    for (const result of results) plan.services.find(service => service.key === result.key)!.image = result.image!;
    if (devMode === "dev") {
      const facts = new Map<string, ImageFacts | undefined>();
      await Promise.all(toBuild.map(async service => void facts.set(service.key, await ensureImageFacts(service, state, service.image))));
      annotateDev(plan, state.dir, devMode, service => facts.get(service.key));
      // A directory the container keeps from its image is mounted under the read-only source: its mount point must exist there.
      const made = makeKeptMountPoints(plan);
      mark("up:dev-decided", { dev: plan.services.filter(service => service.dev).length, made: made.length });
      if (!quiet) for (const service of toBuild) out(`  ${c.dim("·")}  ${pad(service.name, 10)} ${c.dim(`${service.mode}: ${service.modeChosen}`)}`);
    }
  }

  mark("up:built", { services: toBuild.length });
  // Built images are known now, so this is the compose file that will run.
  // The workspace path: the port the daemon answers the router's hold on is chosen before the router's file is written.
  await ensureHoldPort(state.dir);
  let rendered = (loaded.rendered = render(plan, state.dir));
  const changes = diffApplied(state.state.applied, rendered.compose.services);

  state.write("compose.json", `${JSON.stringify(rendered.compose, null, 2)}\n`, 0o600);
  state.write("router/Caddyfile", rendered.caddyfile, 0o600);
  mkdirSync(state.path("router", "site"), { recursive: true });
  state.write("router/site/index.html", renderSite(plan));
  mkdirSync(state.path("cron"), { recursive: true });
  state.write("cron/root", rendered.crontab);

  section("Start");
  await feedServed;
  mark("up:router-served");
  const startedAt = performance.now();
  const found = await compose.psAsync();
  // A carried container that exited non-zero is never started again as it is (src/compose.ts `untrusted`): removed, and created by its wave.
  const distrusted = untrusted(found, rendered.oneShot);
  if (distrusted.length) {
    const removed = await docker(["rm", "-f", ...distrusted.map(row => row.id)]);
    mark("up:untrusted-removed", { count: distrusted.length, ok: removed.status === 0, names: distrusted.map(row => `${row.name} (exited ${row.exitCode})`).join(", ") });
  }
  const existing = distrusted.length ? await compose.psAsync() : found;
  feed.publish(loaded, { phase: "starting", containers: existing });
  const before = new Set(existing.map(container => container.id));
  const running = new Set(existing.filter(container => container.state === "running").map(container => container.service));
  // A new deployment of a service: its own configuration changed, so its containers are replaced (src/diff.ts).
  const changed = new Set(changes.filter(redeploys).map(change => change.service));

  // Three waves, each started without Compose's own dependency handling:
  // data first, then pre-deploy commands, then everything else. A pre-deploy
  // command runs only when its service is being deployed (new, changed or not
  // running), as on Railway, not on every `up`.
  const isData = (key: string) => key === STORAGE_KEY || plan.services.some(service => service.key === key && service.kind === "database");
  const owner = (key: string) => key.slice(0, -"-predeploy".length);
  // The follower's apply (an edit to a stack that is up) leaves alone what the edit cannot have touched: a service whose
  // rendered definition is the one last applied, with every replica running and not failing its healthcheck, is not handed
  // to Compose at all. A person's `rlocal up` hands Compose everything, as before.
  const settled = settledKeys(flags.reapply ? changes : [], existing, rendered.compose.services, key => plan.services.find(service => service.key === key)?.replicas ?? 1);
  // In a copy, the data is a copy of data this very pre-deploy command already ran on, from this very image: it is not
  // run again. Anything else (the tree changed, so the image did; another command; no record of an apply) and it runs.
  // The same holds for the services of a workspace started again after a seal (RLOCAL_SAME_DATA, set by the daemon's
  // unseal): the data is the very data the step ran on, and nothing ran while it was sealed.
  const sameData = process.env.RLOCAL_SAME_DATA || undefined;
  const held = new Set(predeploysHeld(copyOf || sameData, state.state.applied, rendered.compose.services, rendered.oneShot));
  for (const key of held) {
    const service = plan.services.find(candidate => candidate.key === owner(key));
    stages.emit({ stage: "pre-deploy-end", service: service?.name ?? owner(key), key, exitCode: 0, skipped: true, reason: copyOf ? `already run on the data this machine's is a copy of (${copyOf})` : `already run on this data, from the same image (${sameData})` });
    line(sym.ok, service?.name ?? owner(key), c.dim(`pre-deploy: ${service?.preDeploy.join(" && ")}`), c.dim(copyOf ? "not run again: the data is a copy it already ran on, same image" : "not run again: it already ran on this data, same image"));
  }
  mark("up:copy-start", { copy: Boolean(copyOf), preDeployHeld: held.size });
  const waves = [
    rendered.longRunning.filter(isData),
    rendered.oneShot.filter(key => (changed.has(key) || changed.has(owner(key)) || !running.has(owner(key))) && !held.has(key)),
    rendered.longRunning.filter(key => !isData(key)),
  ];
  const events = new ContainerEvents(plan.slug);
  let outcome: WatchResult = { ok: true };
  // The services' containers are CREATED (not started) while the data wave waits for its health: creating is most
  // of what the services' own `up` then has left to do before it starts them. Only for a service that has no
  // container at all (a first up, a fork, the start after a seal), so that no running container is ever replaced
  // before its data is ready; and nothing is started before the data is healthy and the
  // pre-deploy has run, as before. A create that fails costs nothing: the services' `up` creates what is missing.
  let created: Promise<unknown> | undefined;
  const servicesWave = waves[2]!.filter(key => !existing.some(row => row.service === key));
  const createEarly = process.env.RLOCAL_NO_EARLY_CREATE !== "1" && waves[0]!.length > 0 && servicesWave.length > 0;
  /** The services whose dev command has not come up healthy before (rlocal's record says which have). */
  const devTrial = (): Set<string> => {
    const proven = readDevState(state.dir).proven ?? {};
    return new Set(plan.services.filter(service => service.dev?.command && proven[service.name] !== service.dev.command).map(service => service.key));
  };
  try {
    for (const [index, all] of waves.entries()) {
      const wave = index === 1 || settled.structural ? all : all.filter(key => !settled.keys.has(key));
      const name = ["data", "pre-deploy", "services"][index] ?? String(index);
      if (wave.length === 0) {
        if (all.length) mark("up:wave-skipped", { wave: index, name, count: all.length });
        continue;
      }
      // State each replica count outright instead of leaving it to the
      // compose file's `deploy.replicas`.
      const scale = wave.flatMap(key => {
        const service = plan.services.find(candidate => candidate.key === key);
        return service && !service.cron ? ["--scale", `${key}=${service.replicas}`] : [];
      });
      const args = ["up", "-d", "--no-deps", "--quiet-pull", ...(index === waves.length - 1 && wave.length === all.length ? ["--remove-orphans"] : []), ...scale, ...wave];
      mark("up:wave-start", { wave: index, name, count: wave.length, skipped: all.length - wave.length });
      // One Compose command at a time on the project: a later wave's `up` waits for the early create to end.
      if (index > 0 && created) await created;
      // Compose hands a replaced container the volumes of the one before it, and the directories a dev-mode service
      // keeps from its image (its dependencies) are volumes of the container's own: one that is being redeployed is
      // removed with them first, so that they are filled from the image it now runs.
      if (index > 0) {
        const serviceOf = (key: string) => plan.services.find(service => service.key === (index === 1 ? owner(key) : key));
        const stale = existing.filter(row => wave.includes(row.service) && serviceOf(row.service)?.dev?.keep.length && (changed.has(row.service) || (index === 1 && changed.has(owner(row.service)))));
        if (stale.length) {
          if (index === 2) await docker(["stop", "-t", "3", ...stale.map(row => row.id)]);
          const removed = await docker(["rm", "-f", "-v", ...stale.map(row => row.id)]);
          mark("up:dev-volumes-renewed", { wave: index, count: stale.length, ok: removed.status === 0 });
        }
      }
      const up = compose.start(args);
      if (index === 0 && createEarly) {
        const scaleOf = servicesWave.flatMap(key => {
          const service = plan.services.find(candidate => candidate.key === key);
          return service && !service.cron ? ["--scale", `${key}=${service.replicas}`] : [];
        });
        // After the data wave's own `up` has returned (its containers exist and the network with them), while its health is waited for.
        created = up.then(() => (mark("up:create-early-start", { count: servicesWave.length }), compose.start(["create", "--quiet-pull", ...scaleOf, ...servicesWave]))).then(result => mark("up:create-early-end", { ok: result.status === 0 }), () => undefined);
      }
      outcome = await follow(loaded, up, startedAt, line, before, wave, index === 1, events, flags.reapply ? 1 : 2, index === 2 ? devTrial() : undefined);
      mark("up:wave-end", { wave: index, name, ok: outcome.ok });
      if (!outcome.ok) break;
    }
    // A dev command is tried, never trusted: one that does not come up healthy is given up for the production start
    // command on the mounted tree, restarted on an edit, and rlocal's record says why (/state repeats it). A guess
    // never leaves a service down. One service at a time; a service that fails without a dev command is a failure.
    for (let tries = 0; !outcome.ok && outcome.key && tries < plan.services.length; tries += 1) {
      const service = plan.services.find(candidate => candidate.key === outcome.key);
      const command = service?.dev?.command;
      if (!service || !command) break;
      // A service that does not come up healthy and references a service that is off in this slice: the reference is
      // the likely cause, and the start command on the same variables would wait the same time over again for the
      // same answer (found live: 857 s, two waits of the health check's whole budget). Said, and not tried twice.
      const dead = deadReferences(plan, service.name);
      if (dead.length && /healthcheck failed/.test(outcome.reason ?? "")) {
        if (!/does not resolve here/.test(outcome.reason ?? "")) line(sym.warn, service.name, c.red(`not healthy, and the likely cause is a reference that does not resolve here: ${dead.join("; ")}. Its dev command was not given up for it`));
        break;
      }
      const why = `dev command \`${command}\` did not answer${service.port ? ` on port ${service.port}` : ""} (${outcome.reason ?? "it did not come up"}); restarting on edit instead`;
      // What was seen of it, for whoever chooses the next one (/state modes.<service>.found): whether it had exited and with what, and its last lines.
      const now = await compose.psAsync();
      const mine = now.filter(row => row.service === service.key);
      const seen = mine[0] ? (await docker(["inspect", "--format", "{{.State.Running}} {{.State.ExitCode}}", mine[0].id])).stdout.trim().split(" ") : [];
      const lines = mine[0] ? stages.lastLines(mine[0].name, 12) : [];
      recordRejected(state.dir, service.name, { command, why, at: new Date().toISOString(), ...(service.port ? { port: service.port } : {}), ...(seen[0] === "false" && Number.isInteger(Number(seen[1])) ? { exitCode: Number(seen[1]) } : {}), ...(lines.length ? { lines } : {}) });
      annotateDev(plan, state.dir, devMode, each => imageFacts(each, state));
      rendered = loaded.rendered = render(plan, state.dir);
      state.write("compose.json", `${JSON.stringify(rendered.compose, null, 2)}\n`, 0o600);
      line(sym.warn, service.name, c.red(why));
      mark("up:dev-fell-back", { service: service.name });
      if (mine.length) await docker(["rm", "-f", "-v", ...mine.map(row => row.id)]);
      // What Docker said of the containers just removed (each exit of a command that kept exiting, and the removal's
      // own) is not the next start's: found live, the start command was called "keeps crashing" on its
      // predecessor's exits. They are read off here, and the removed containers are known as the last run's.
      events.drain();
      const again = waves[2]!;
      const scale = again.flatMap(key => {
        const each = plan.services.find(candidate => candidate.key === key);
        return each && !each.cron ? ["--scale", `${key}=${each.replicas}`] : [];
      });
      outcome = await follow(loaded, compose.start(["up", "-d", "--no-deps", "--quiet-pull", ...scale, ...again]), performance.now(), line, new Set(now.map(row => row.id)), again, false, events, 2, devTrial());
      mark("up:wave-end", { wave: 2, name: "services", ok: outcome.ok, again: true });
    }
    // A dev command that came up healthy is proven: it is not on trial at its next start.
    if (outcome.ok) {
      const proven = plan.services.filter(service => service.dev?.command && readDevState(state.dir).proven?.[service.name] !== service.dev.command);
      if (proven.length) updateDevState(state.dir, record => void proven.forEach(service => ((record.proven ??= {})[service.name] = service.dev!.command!)));
    }
  } finally {
    events.close();
    await created;
  }
  if (!outcome.ok) {
    // What the plan warned of is said with the failure, not only after a start that worked: a reference to a service
    // that is off in this slice is the likely reason a service does not come up healthy.
    if (!quiet) for (const note of plan.warnings) out(`  ${sym.warn}  ${c.bold(note.subject)}  ${note.message}`);
    // The containers that run now are of THIS plan (its slice), whatever became of their health: the daemon goes by
    // it from here, as after a start that worked. Otherwise its checks and syncs are of a plan nothing runs any more
    // (found live: a store left out of the slice was "lost" to a check of the slice before).
    if (!flags.serve && !served && !flags.reapply) {
      writeAppliedPlan(state.dir, planOptions(flags));
      if (await waitForServer(state.dir, 2000).catch(() => false)) await requestServer(state.dir, "/plan", {}).catch(() => undefined);
    }
    return undefined;
  }
  // The router takes its file up by itself, a moment after it is written (`caddy run --watch`); until then it serves
  // the routes and frame headers of the file before. Nothing is called ready or live before it serves this render's
  // file (found live: a probe and a reader in that moment saw the mode before). A file that did not change is served already.
  const routerFile = routerFileId(rendered.caddyfile);
  if (routerFile) {
    const took = await feed.routerTookUp(plan.router.port, routerFile);
    mark("up:router-file", { ok: took.ok, ms: took.ms });
    if (!took.ok) out(`  ${sym.warn}  ${c.bold("router")}  has not taken up its new file after ${Math.round(took.ms / 1000)} s (${took.serving ? "it still serves the one before" : "it does not say which it serves"}): for a moment its addresses may answer as before this up`);
  }
  if (rendered.cron.length && !(flags.reapply && rendered.cron.every(key => existing.some(row => row.service === key) && changes.find(change => change.service === key)?.kind === "same"))) {
    const created = compose.run(["create", ...rendered.cron]);
    if (created.status !== 0) {
      out(`${sym.fail} could not create cron containers\n${created.stderr}`);
      return undefined;
    }
    for (const key of rendered.cron) {
      const service = plan.services.find(candidate => candidate.key === key)!;
      if (!quiet) line(sym.clock, service.name, c.dim(`scheduled ${service.cron} UTC`), c.dim(`rlocal run ${service.name}`));
    }
  }

  state.state.applied = rendered.compose.services as Record<string, unknown>;
  state.save();
  mark("up:state-saved");
  // What is left is housekeeping: nothing below changes what serves.
  // The old image tags are dropped without holding this process, and in the daemon (`served`) without
  // holding the apply either: the generation is live and said so before a single `rmi` runs. One invariant stands
  // in the way of dropping them at any time whatever: a prune that lists a repository's tags AFTER the next build
  // has pinned its new one would remove that tag before Compose has used it. So the next apply waits for this
  // prune to end before it builds (`tidying`), and a prune never overlaps a build.
  const tidy = async () => {
    feed.publishChanges(loaded);
    mark("up:changes-published");
    const pruning = Promise.all(toBuild.map(service => pruneImagesAsync(service.build!.tag.replace(/:[^:/]+$/, ""), service.image))).then(() => mark("up:images-pruned"), () => undefined);
    tidying = tidying.then(() => pruning);
    if (!served) await pruning;
  };

  // On the workspace path the daemon is part of what "ready" means: the tools' first call goes to it. It is started
  // here, and has answered a request, before anything below says the project is ready.
  if (!flags.serve && !served) {
    // What was just applied is the plan the daemon goes by from here: recorded for a daemon that starts later, and
    // handed to the one that runs (which is not restarted for it). A follower's `up --reapply` chose nothing itself.
    if (!flags.reapply) writeAppliedPlan(state.dir, planOptions(flags));
    ensureServer(flags, loaded);
    const boundMs = process.env.RLOCAL_DAEMON === "external" ? 90_000 : 20_000;
    const answers = await waitForServer(state.dir, boundMs);
    mark("up:daemon-answers", { ok: answers });
    if (answers && !flags.reapply) {
      const handed = await requestServer(state.dir, "/plan", {}).catch(() => undefined);
      mark("up:daemon-plan", { ok: handed?.status === 200 });
    }
    // "Did not answer" is what it is only when nothing answered: a daemon that answers and does not serve says why.
    const there = answers ? undefined : await requestServer(state.dir, "/state", {}).catch(() => undefined);
    const why = there?.status === 200 ? lockLine(there.reply as LockSeen) : undefined;
    if (!answers && why) throw new Error(`the project's services are up and rlocal's daemon answers, but ${why}: it serves no workspace tool until that is lifted.`);
    if (!answers) throw new Error(`the project's services are up, but rlocal's daemon did not answer within ${boundMs / 1000} s (${there ? `it answered ${there.status} to /state` : `nothing listens on its socket${readServer(state.dir) ? `; its record names pid ${readServer(state.dir)!.pid}` : "; it left no record"}`}), so the project is not ready for the workspace tools. Run rlocal up again: it starts the daemon if none runs and waits for its answer.`);
  }

  const touched = hadApplied ? foldPredeploy(changes.filter(change => change.kind !== "same")) : [];
  if (quiet) {
    const summary = touched.map(change => `${change.service} (${change.fields.join(", ")})`).join("; ");
    // The moment the change is live: said (and the state feed told) before any housekeeping.
    if (flags.reapply) out(`  ${watching.appliedLine(classify(hadApplied ? changes : []))}`);
    out(`  ${sym.ok}  ${summary ? `live in ${duration(performance.now() - started)}: ${summary}` : c.dim(`nothing to replace (${duration(performance.now() - started)})`)}`);
    // Let those two lines leave this process before the housekeeping (which blocks it) begins.
    await new Promise(resolve => setTimeout(resolve, 0));
    live?.(loaded, await compose.psAsync());
    await tidy();
    for (const note of plan.warnings) out(`  ${sym.warn}  ${c.bold(note.subject)}  ${note.message}`);
    return loaded;
  }
  live?.(loaded, await compose.psAsync());
  await tidy();

  heading(`Ready in ${duration(performance.now() - started)}`);
  const rows: string[][] = [];
  for (const service of plan.services) {
    if (service.publicUrl) rows.push([c.bold(service.name), c.cyan(service.publicUrl)]);
  }
  for (const service of plan.services) {
    if (service.kind !== "database") continue;
    const publicUrl = Object.entries(service.env).find(([name]) => name.endsWith("_PUBLIC_URL"))?.[1];
    rows.push([c.bold(service.name), publicUrl ? c.cyan(flags.showValues ? publicUrl.value : publicUrl.masked ?? publicUrl.value) : c.cyan(`localhost:${service.tcp[0]?.host}`)]);
  }
  if (plan.storage) rows.push([c.bold(plan.buckets.map(bucket => bucket.name).join(", ")), c.cyan(plan.storage.hostEndpoint)]);
  rows.push([c.dim("canvas"), c.cyan(plan.router.canvasUrl)]);
  out(table(rows));

  if (touched.length) {
    // On a re-run, say what changed since the last one.
    heading("Changed since the last up");
    out(table(touched.map(change => [change.kind === "add" ? sym.add : change.kind === "remove" ? sym.remove : sym.change, c.bold(change.service), c.dim(change.fields.join(", "))])));
  }
  notes(plan);
  out();
  out(c.dim("  rlocal check   prove the wiring      rlocal logs -f   follow logs      rlocal down   stop"));
  return loaded;
}

/**
 * The daemon's own production build (src/workspace-server.ts `productionBuild`): the image of each service in dev
 * mode whose image is not of the tree as it is, one service at a time, started on nothing. Stopped by the signal.
 */
async function buildProductionImages(plan: LocalPlan, state: Loaded["state"], signal: AbortSignal): Promise<{ ok: boolean; superseded?: boolean; built?: string[]; lines?: string[] }> {
  const due = plan.services.filter(service => service.build && service.dev && !builtImage(service, state)?.current);
  if (due.length === 0) return { ok: true, built: [] };
  const railpack = due.some(service => service.build!.builder === "railpack") ? await ensureRailpack() : undefined;
  const built: string[] = [];
  for (const service of due) {
    if (signal.aborted) return { ok: false, superseded: true, built };
    const result = await buildService(service, state, railpack, { pinFrontend: true, abort: signal });
    if (signal.aborted) return { ok: false, superseded: true, built };
    if (!result.ok) return { ok: false, built, lines: [`the production image of ${service.name} did not build`, ...tail(result.log, 12).split("\n")] };
    built.push(service.name);
    mark("production:built", { service: service.name, ms: Math.round(result.ms) });
  }
  return { ok: true, built };
}

interface WatchResult {
  ok: boolean;
  /** On failure: the service that failed, and in what words. */
  key?: string;
  reason?: string;
}

/** How long a NEW container with no healthcheck must have stayed up before it is called ready. A service with a healthcheck never waits this. */
const UNPROBED_SETTLE_MS = 1000;

// Follows `docker compose up` and prints each service once, when it reaches
// its final state: a one-shot exits 0, a service is running and, if it has a
// healthcheck, healthy. It looks when Docker says something happened (a
// container started, died, turned healthy), not on a timer; a new container
// with a healthcheck is also asked its own healthcheck directly, quickly at
// first and then less often, so a service that is ready in 100 ms is seen
// ready in 100 ms without Docker probing every container that often for good.
/** In the daemon: told each time an apply in hand has one service ready (the hold for that service lets go then). */
let onServiceReady: ((key: string) => void) | undefined;
/** In the daemon: told the plan each apply that succeeded was of. */
let onApplied: ((loaded: Loaded) => void) | undefined;

async function follow(
  loaded: Loaded,
  upRun: Promise<{ status: number; output: string }>,
  startedAt: number,
  line: ReturnType<typeof progress>,
  before: Set<string>,
  expected: string[],
  oneShot: boolean,
  events: ContainerEvents,
  /** How many times a new container may exit non-zero before the wave is called failed. */
  crashLimit: number,
  /**
   * Services whose dev command is on trial (it has not come up healthy before): given up when its container exits,
   * when what it printed reads as an error and it does not answer, or at `DEV_TRIAL_MS` without an answer; never at
   * the service's whole start bound. The caller then falls back, so a guess does not leave a service down for minutes.
   */
  trial: Set<string> = new Set(),
): Promise<WatchResult> {
  const { plan, compose } = loaded;
  const byKey = new Map(plan.services.map(service => [service.key, service]));
  const done = new Set<string>();
  // How long each service may take comes from its own healthcheck timeout, counted from when its container exists
  // (src/progress.ts). --start-timeout / RLOCAL_START_TIMEOUT replace it; RLOCAL_START_TIMEOUT_SCALE stretches it.
  const track = new stages.WaveTracker(plan, before, oneShot, { override: stages.startTimeoutOverride(loaded.state.state.startTimeout), scale: Number(process.env.RLOCAL_START_TIMEOUT_SCALE) || 1 });
  track.begin(expected);
  let upResult: { status: number; output: string } | undefined;
  // Something to look at that Docker does not announce: `compose up` exited, or one of our own probes answered.
  let kick: (() => void) | undefined;
  const nudge = () => kick?.();
  void upRun.then(result => {
    upResult = result;
    mark("up:compose-exit", { status: result.status });
    nudge();
  });
  // Our own asking of a new container's healthcheck: id -> where it stands.
  const probes = new Map<string, { passed: boolean; asking: boolean; nextAt: number; delay: number; asked: number; since?: number; execAt?: number; noDirect?: boolean; failing?: number }>();
  // Asked from this process where the container's address can be reached (Linux, where Docker's networks are this
  // machine's own): a connection, not a `docker exec` (src/probe.ts). RLOCAL_PROBE=exec is the old asking.
  const direct = process.platform === "linux" && process.env.RLOCAL_PROBE !== "exec";
  const addresses = new Map<string, string>();
  let addressing = false;
  const crashes = new Map<string, number>();
  const lastExit = new Map<string, number>();
  // The workspace path: a container of this wave that exits on start is started again here, by its own policy.
  const retrying = new WaveRetries();
  /** Services whose first crash of a first bring-up has been reported while they retry. */
  const said = new Set<string>();
  const lastStart = new Map<string, number>();
  const firstSeen = (id: string, now: number): number => {
    if (!lastStart.has(id)) lastStart.set(id, now);
    return lastStart.get(id)!;
  };
  let lastInspect = 0;
  /** A dev command on trial: when its new containers were first seen running, and when its output first read as an error. */
  const trials = new Map<string, { since: number; brokenAt?: number; readAt: number }>();

  const label = (key: string): string[] => {
    const service = byKey.get(key);
    if (key === ROUTER_KEY) return ["router", c.dim(`${plan.router.routes.length} routes on port ${plan.router.port}`)];
    if (key === STORAGE_KEY) return [plan.buckets.map(bucket => bucket.name).join(", "), c.dim("bucket storage ready")];
    if (key === CRON_KEY) return ["scheduler", c.dim("cron ready")];
    if (key.endsWith("-predeploy")) {
      const owner = byKey.get(key.slice(0, -"-predeploy".length));
      return [owner?.name ?? key, c.dim(`pre-deploy: ${owner?.preDeploy.join(" && ")}`)];
    }
    if (!service) return [key, ""];
    if (service.healthcheck?.path) return [service.name, c.dim(`healthy at ${service.healthcheck.path}${service.replicas > 1 ? ` (${service.replicas} replicas)` : ""}`)];
    if (service.healthcheck) return [service.name, c.dim("accepting connections")];
    return [service.name, c.dim(`running${service.replicas > 1 ? ` (${service.replicas} replicas)` : ""}`)];
  };

  const fail = (key: string, container: Container | undefined, reason: string): WatchResult => {
    track.failed(key, container, reason);
    line(sym.fail, label(key)[0]!, c.red(reason));
    if (container) {
      // A crash loop repeats itself; show each distinct line once.
      const lines = [...new Set(containerLogs(container.name, 40).split("\n").map(text => text.replace(/"t":\{[^}]*\},?/, "")))].filter(Boolean).slice(-12);
      for (const text of lines) out(`    ${c.dim(text.length > 200 ? `${text.slice(0, 197)}…` : text)}`);
    }
    out();
    out(c.dim(`  rlocal logs ${key}   for the full log`));
    return { ok: false, key, reason };
  };

  // The last listing of the containers, and what it was taken with (src/compose.ts `listAgain`).
  let rows: Container[] = [];
  let listed: { at: number; compose: typeof upResult } | undefined;
  while (true) {
    const now = Date.now();
    const drained = events.drain();
    for (const event of drained) {
      if (event.action === "die") retrying.exited(event.id);
      // A new container of this wave exiting non-zero is a crash, known the moment it happens.
      if (event.action === "die" && !oneShot && expected.includes(event.service) && !before.has(event.id) && (event.exitCode ?? 0) !== 0) {
        crashes.set(event.service, (crashes.get(event.service) ?? 0) + 1);
        lastExit.set(event.service, event.exitCode ?? 1);
        await retrying.died(event.id, event.exitCode ?? 1, crashes.get(event.service)!, crashLimit, now);
      }
      // When a container (last) started, by this machine's clock: what "has stayed up since" is counted from.
      if (event.action === "start" || event.action === "die") lastStart.set(event.id, now);
    }
    const restarted = await retrying.run(now);
    for (const id of restarted) lastStart.set(id, now);
    // Asked without holding this process: the daemon answers reads and edits while a wave is followed. And not on
    // every turn: a turn that only a probe of ours caused has nothing new to list.
    if (listAgain({ listed: listed !== undefined, sinceMs: now - (listed?.at ?? 0), events: drained.length, started: restarted.length, composeEnded: listed?.compose !== upResult, live: events.live })) {
      const compose_ = upResult;
      rows = await compose.psAsync();
      listed = { at: Date.now(), compose: compose_ };
    }
    // Docker's word for a container's health, or ours when we asked its healthcheck ourselves and it passed.
    const healthy = (row: Container) => row.health === "healthy" || probes.get(row.id)?.passed === true;
    track.observe(expected, rows.map(row => (row.health === "starting" && healthy(row) ? { ...row, health: "healthy" } : row)), Boolean(upResult));
    let soonest = Infinity;
    for (const key of expected) {
      if (done.has(key)) continue;
      const mine = rows.filter(row => row.service === key);
      if (mine.length === 0) continue;
      // A container from the previous run may be about to be replaced; it
      // only counts once `up` has finished and left it in place.
      if (!upResult && mine.some(row => before.has(row.id))) continue;
      if (oneShot) {
        // A pre-deploy container is reused, so wait for this run to finish.
        if (!upResult) continue;
        const container = mine[0]!;
        if (container.state !== "exited") continue;
        if (container.exitCode !== 0) return fail(key, container, `exited ${container.exitCode}`);
      } else {
        const service = byKey.get(key);
        const wanted = service?.replicas ?? 1;
        // A service that is never restarted and exits 0 has finished its
        // work; that is a result, not a failure.
        const runsOnce = service?.restart === "no";
        if (runsOnce && upResult && mine.length >= wanted && mine.every(row => row.state === "exited" && row.exitCode === 0)) {
          done.add(key);
          track.ready(key, { ms: performance.now() - startedAt, ranToCompletion: true });
          line(sym.ok, label(key)[0]!, c.dim("ran to completion, exited 0"), c.dim(duration(performance.now() - startedAt)));
          continue;
        }
        const dead = mine.find(row => (row.state === "exited" || row.state === "dead") && !retrying.has(row.id));
        // When Compose itself failed, its own last word is the reason (a container it could not start is left exited).
        // A service that has used up its tries is said below as what it is ("keeps crashing"), not as one exit.
        const spent = crashLimit > 1 && (crashes.get(key) ?? 0) >= crashLimit;
        if (dead && upResult && !spent) return fail(key, dead, upResult.status !== 0 ? `exited ${dead.exitCode}; docker compose up said: ${composeSaid(upResult.output)}` : `exited ${dead.exitCode}`);
        // Docker's "unhealthy" is as old as its last check (after a thaw it stands until the next one, ten seconds
        // at most): the container's own check is run now, and only a failure of that is a failure.
        const unhealthy = mine.find(row => row.health === "unhealthy" && probes.get(row.id)?.passed !== true);
        if (unhealthy) {
          if (!(await ownCheckPasses(unhealthy.name).catch(() => false))) return fail(key, unhealthy, "healthcheck failed");
          probes.set(unhealthy.id, { passed: true, asking: false, nextAt: now, delay: PROBE_FIRST_MS, asked: 1 });
          mark("up:unhealthy-passed-now", { service: key });
        }
        // A service that keeps exiting is restarted by its restart policy and
        // would otherwise look "starting" until the timeout.
        const crashed = crashes.get(key) ?? 0;
        if (trial.has(key)) {
          const fresh = mine.filter(row => !before.has(row.id));
          const anyHealthy = fresh.length > 0 && fresh.every(row => row.state === "running" && (row.health === "" ? false : healthy(row)));
          const exitedNow = devTrialVerdict({ crashed, ...(lastExit.has(key) ? { exitCode: lastExit.get(key)! } : {}), runningMs: 0 });
          if (exitedNow) return fail(key, fresh[0] ?? mine[0], exitedNow);
          if (fresh.some(row => row.state === "running") && !anyHealthy) {
            const state = trials.get(key) ?? { since: now, readAt: 0 };
            trials.set(key, state);
            // What it printed, read once a second from a moment after it started: an error it does not recover from in two seconds is the answer.
            if (now - state.since >= 1000 && now - state.readAt >= 1000) {
              state.readAt = now;
              const broken = readsAsBroken(await linesSince(fresh.map(row => row.name), state.since - 2000).catch(() => []));
              if (broken) state.brokenAt ??= now;
              else delete state.brokenAt;
            }
            const verdict = devTrialVerdict({ crashed, runningMs: now - state.since, ...(state.brokenAt !== undefined ? { brokenMs: now - state.brokenAt } : {}) });
            if (verdict) return fail(key, fresh[0], verdict);
            soonest = Math.min(soonest, 1000);
          }
        }
        // A first bring-up lets a service that exits once try again under its restart policy; what was seen is said
        // at once, as what it is, and taken back in so many words if the service then comes up.
        if (crashed >= 1 && crashed < crashLimit && !said.has(key)) {
          said.add(key);
          const container = mine.find(row => !before.has(row.id)) ?? mine[0];
          const reason = `exited ${lastExit.get(key) ?? 1} on start; restarting under its restart policy (seen once, still trying)`;
          track.failed(key, container, reason);
          line(sym.warn, label(key)[0]!, c.red(reason));
          if (container) for (const text of stages.lastLines(container.name, 6)) out(`    ${c.dim(text.length > 200 ? `${text.slice(0, 197)}…` : text)}`);
        }
        if (crashed >= crashLimit) return fail(key, mine.find(row => !before.has(row.id)) ?? mine[0], crashLimit === 1 ? "crashed on start" : `keeps crashing (exited ${crashed} times)`);
        // Without Docker's events (they could not be had), its restart count says the same, a little later.
        if (!events.live && now - lastInspect > 1000) {
          for (const row of mine) if ((await restartCountAsync(row.name)) >= 3) return fail(key, row, "keeps crashing (restarted 3 times)");
        }
        // Ask a new container's healthcheck ourselves while Docker still calls it starting.
        const test = service?.healthcheck ? probeTest(service.healthcheck) : undefined;
        if (test) {
          for (const row of mine) {
            if (before.has(row.id) || row.state !== "running" || row.health !== "starting") continue;
            const probe = probes.get(row.id) ?? { passed: false, asking: false, nextAt: now, delay: PROBE_FIRST_MS, asked: 0 };
            probes.set(row.id, probe);
            if (probe.passed) continue;
            // A service whose plan holds a reference that does not resolve here (a service off in this slice), and
            // whose health request has been answered, and not with success, for 30 s without a break: the start
            // has failed, and the reference is the likely cause. Decided by the coordinator, 2026-12-07
            // (docs/decisions.md, set-follows-the-slice). Which case applies: (a) a health PATH asked from this
            // process at the container's address (Linux) tells "answered and failed" from "nothing answers", and
            // only that is cut short; a service that has not answered at all keeps its whole budget. (b) Any other
            // check (no path, a store's, a container whose address is not reached from here, RLOCAL_PROBE=exec) is
            // run in the container, exits 1 for both and says nothing: it keeps the ordinary budget, and the
            // reference is said as the likely cause when Docker calls it unhealthy.
            if (probe.failing !== undefined && now - probe.failing >= DEAD_REFERENCE_START_MS) {
              const dead = deadReferences(plan, service!.name);
              if (dead.length) return fail(key, row, `healthcheck failed: it answered, and not with success, for ${Math.round(DEAD_REFERENCE_START_MS / 1000)} s; the likely cause is a reference that does not resolve here: ${dead.join("; ")}`);
            }
            if (!probe.asking && now >= probe.nextAt) {
              probe.since ??= now;
              // The container's address, asked of Docker once for every new container that has none yet.
              if (direct && !probe.noDirect && !addresses.has(row.id)) {
                if (!addressing) {
                  addressing = true;
                  const wanted = rows.filter(each => !before.has(each.id) && each.state === "running" && !addresses.has(each.id)).map(each => each.id);
                  void containerAddresses(wanted).then(found => {
                    for (const id of wanted) addresses.set(id, found.get(id) ?? "");
                    addressing = false;
                    nudge();
                  });
                }
                continue;
              }
              let answered = false;
              const ask = direct && !probe.noDirect ? directProbe({ host: addresses.get(row.id) ?? "", ...(service!.engine ? { engine: service!.engine } : {}), env: Object.fromEntries(Object.entries(service!.env).map(([name, entry]) => [name, entry.value])), ...(service!.healthcheck!.path ? { path: service!.healthcheck!.path } : {}) }, () => { answered = true; }) : undefined;
              // The check in the container: where there is no asking of our own; and once every few seconds beside
              // it, for a service that answers its own check and not this one (it listens on 127.0.0.1 only).
              const inside = !ask || (now - probe.since >= DIRECT_GIVE_UP_MS && now - (probe.execAt ?? probe.since) >= DIRECT_GIVE_UP_MS);
              if (inside) probe.execAt = now;
              probe.asking = true;
              const askedAt = performance.now();
              void (inside ? execOk(row.name, ["/bin/sh", "-c", test]).then(ok => (ok ? "healthy" : "not-yet") as ProbeAnswer) : ask!()).then(answer => {
                probe.asking = false;
                if (answer === "unreachable") probe.noDirect = true;
                const failing = failingSince(probe.failing, { direct: !inside, answer, answered }, Date.now());
                if (failing === undefined) delete probe.failing;
                else probe.failing = failing;
                const ok = answer === "healthy";
                probe.passed = ok;
                if (ok) mark("up:probe-passed", { service: key, how: inside ? "exec" : "direct" });
                probe.asked += 1;
                probe.delay = nextProbeDelay(probe.asked, probe.delay, performance.now() - askedAt);
                probe.nextAt = Date.now() + probe.delay;
                nudge();
              });
            } else if (!probe.asking) soonest = Math.min(soonest, probe.nextAt - now);
          }
        }
        const ready = mine.filter(row => row.state === "running" && (row.health === "" || healthy(row)));
        if (ready.length < wanted || mine.some(row => row.health === "starting" && !healthy(row))) continue;
        // A container with no healthcheck has only "running" to say for itself. One this wave left as it was has been
        // saying it all along; a new one has to have stayed up for a moment since it (last) started, or a service that
        // exits at once would be called ready between two restarts.
        if (mine.some(row => row.health === "")) {
          if (!upResult) continue;
          const fresh = mine.filter(row => row.health === "" && !before.has(row.id));
          const since = Math.max(0, ...fresh.map(row => lastStart.get(row.id) ?? firstSeen(row.id, now)));
          if (fresh.length && now - since < UNPROBED_SETTLE_MS) {
            soonest = Math.min(soonest, UNPROBED_SETTLE_MS - (now - since));
            continue;
          }
        }
      }
      done.add(key);
      const [name, detail] = label(key);
      const kept = !oneShot && mine.every(row => before.has(row.id));
      track.ready(key, { ms: performance.now() - startedAt, unchanged: kept });
      if (!oneShot) onServiceReady?.(key);
      const recovered = said.has(key) ? ` (recovered: it exited ${crashes.get(key)} time${crashes.get(key) === 1 ? "" : "s"} on start, then came up)` : "";
      line(sym.ok, name!, `${detail!}${recovered ? c.dim(recovered) : ""}`, c.dim(kept ? "unchanged" : duration(performance.now() - startedAt)));
    }
    if (now - lastInspect > 1000) lastInspect = now;
    if (done.size === expected.length) {
      // Every service looks ready, but Compose may still be working (removing
      // a replica that was scaled away, for one). Nothing else may touch the
      // project until it has exited.
      const finished = await upRun;
      if (finished.status === 0) return { ok: true };
      upResult = finished;
    }
    if (upResult && upResult.status !== 0) {
      const pending = expected.find(key => !done.has(key)) ?? expected[0]!;
      const container = rows.find(row => row.service === pending) ?? rows.find(row => row.state === "exited" && row.exitCode !== 0);
      const lastLine = composeSaid(upResult.output);
      return fail(container?.service ?? pending, container, lastLine || "docker compose up failed");
    }
    const late = track.overdue(expected, done, rows, Boolean(upResult));
    if (late) return fail(late.key, rows.find(row => row.service === late.key), late.reason);
    // Until Docker says something changed, `compose up` exits or a probe of ours is due; a look every second regardless.
    soonest = Math.min(soonest, retrying.next());
    await Promise.race([events.wait(Math.max(20, Math.min(1000, soonest))), new Promise<void>(resolve => (kick = resolve))]);
    kick = undefined;
  }
}

// ---- plan ----------------------------------------------------------------

async function plan(flags: Flags): Promise<void> {
  const loaded = await load({ ...flags, refresh: true });
  const { plan: local, rendered, state } = loaded;
  if (flags.json) {
    out(JSON.stringify({ plan: redact(local, flags.showValues), compose: flags.showValues ? rendered.compose : undefined, ...(loaded.environment ? { environment: loaded.environment } : {}) }, null, 2));
    return;
  }
  banner(loaded);
  heading("Plan");
  out(resourceTable(local));

  // What was applied is compared with the file rendered in the modes it was applied in: a service whose source is
  // mounted under a dev command differs from its production rendering in its command and its volumes, and neither
  // is a change to configuration.
  const modes = appliedModes(state.state.applied);
  if (Object.values(modes).includes("dev")) modesApplied(local, state.dir, modes, service => imageFacts(service, state));
  const changes = diffApplied(state.state.applied, Object.values(modes).includes("dev") ? render(local, state.dir).compose.services : rendered.compose.services);
  heading(state.state.applied ? "Changes since the last up" : "Changes");
  const touched = foldPredeploy(changes.filter(change => change.kind !== "same"));
  if (touched.length === 0) {
    out(c.dim("  No changes to configuration. Code services rebuild from the working tree on every up."));
  } else {
    out(table(touched.map(change => [change.kind === "add" ? sym.add : change.kind === "remove" ? sym.remove : sym.change, c.bold(change.service), c.dim(change.fields.join(", "))])));
    const counts = { add: 0, change: 0, remove: 0 };
    for (const change of touched) counts[change.kind as "add" | "change" | "remove"] += 1;
    out();
    out(`  ${counts.add} to add, ${counts.change} to change, ${counts.remove} to remove`);
  }
  // An IaC file and a live environment: what differs between them, and which one this plan follows.
  const differs = loaded.environment?.differences;
  if (differs) {
    const live = loaded.environment!;
    heading(`${live.truth === "environment" ? "The IaC file differs from" : "Differs from"} environment ${live.environment.name} of ${live.project.name}`);
    if (differs.length === 0) out(c.dim("  Nothing: the file and the environment describe the same thing."));
    else out(table(differs.map(difference => [c.bold(difference.resource), difference.field, c.dim("file"), difference.file ?? c.dim("absent"), c.dim("environment"), difference.environment ?? c.dim("absent")])));
    out();
    out(c.dim(`  This plan follows the ${live.truth === "environment" ? "environment" : "file"}. --truth ${live.truth === "environment" ? "file" : "environment"} follows the other.`));
  }
  notes(local);
}

function hide(entry: LocalService["env"][string]): LocalService["env"][string] {
  const { masked, ...rest } = entry;
  return masked === undefined ? entry : { ...rest, value: masked };
}

// A pre-deploy step is part of its service, not a resource of its own.
function foldPredeploy<T extends { service: string; kind: string }>(changes: T[]): T[] {
  return changes.filter(change => {
    if (!change.service.endsWith("-predeploy")) return true;
    const owner = change.service.slice(0, -"-predeploy".length);
    return !changes.some(other => other.service === owner && other.kind === change.kind);
  });
}

function redact(local: LocalPlan, showValues: boolean): LocalPlan {
  if (showValues) return local;
  return {
    ...local,
    ...(local.storage ? { storage: { ...local.storage, accessKey: mask(local.storage.accessKey), secretKey: mask(local.storage.secretKey) } } : {}),
    services: local.services.map(service => ({
      ...service,
      env: Object.fromEntries(Object.entries(service.env).map(([name, entry]) => [name, hide(entry)])),
    })),
  };
}

// ---- status --------------------------------------------------------------

async function status(flags: Flags): Promise<void> {
  requireDocker();
  const loaded = await load(flags).catch(error => {
    // A file that no longer evaluates is exactly when the follower has something to say: what failed, and what still serves.
    const lines = flags.json ? [] : watching.followingLines(watching.followingHere(flags.cwd, flags.file));
    if (lines.length === 0) throw error;
    process.stderr.write(`${c.red("error")} ${error instanceof Error ? error.message : String(error)}\n\n`);
    for (const text of lines) out(`  ${/FAILED/.test(text) ? c.red(text) : c.dim(text)}`);
    process.exitCode = 1;
    return undefined;
  });
  if (!loaded) return;
  const { plan: local, compose } = loaded;
  const rows = compose.ps();
  feed.publish(loaded, { containers: rows });
  const follower = watching.following(loaded.state.dir);
  // How an edit reaches each service (`up` says status tells): the daemon's own word, /state.modes, which is what
  // runs now (a check's production image and a dev server that failed included). With no daemon to ask, what the
  // applied Compose file started, and said as that.
  let modes: Record<string, ModeSaid> | undefined;
  let modesFrom = "";
  if (rows.length) {
    const asked = await requestServer(loaded.state.dir, "/state", {}).catch(() => undefined);
    modes = asked?.status === 200 ? (asked.reply as { modes?: Record<string, ModeSaid> }).modes : undefined;
    if (!modes) {
      let applied: Record<string, unknown> | undefined;
      try {
        applied = (JSON.parse(readFileSync(join(loaded.state.dir, "compose.json"), "utf8")) as { services?: Record<string, unknown> }).services;
      } catch {}
      modes = modesApplied(local, loaded.state.dir, appliedModes(applied), service => imageFacts(service, loaded.state));
      modesFrom = "rlocal's daemon does not answer: this is what was last started, and nothing makes an edit live beyond a dev server's own reload until rlocal up starts it";
    }
  }
  if (flags.json) {
    out(JSON.stringify({ project: local.project, slug: local.slug, routerPort: local.router.port, containers: rows, following: follower ?? null, ...(modes ? { modes: Object.fromEntries(Object.entries(modes).map(([name, said]) => [name, { mode: said.mode, chosen: said.chosen, ...(said.command ? { command: said.command } : {}), ...(said.failed ? { failed: said.failed.at } : {}) }])) } : {}) }, null, 2));
    return;
  }
  banner(loaded);
  out();
  if (rows.length === 0) {
    out(c.dim("  Nothing is running. Start it with: rlocal up"));
    return;
  }
  const alone = feed.routerAlone(loaded, rows);
  if (alone) {
    for (const text of alone) out(`  ${text}`);
    return;
  }
  const lines: string[][] = [];
  for (const service of local.services) {
    const mine = rows.filter(row => row.service === service.key);
    const running = mine.filter(row => row.state === "running");
    let state: string;
    if (service.cron) {
      const last = mine[0];
      state = !last ? c.dim("not created") : last.state === "running" ? c.green("running now") : last.state === "exited" ? c.dim(`last run exited ${last.exitCode}`) : c.dim(`scheduled ${service.cron}`);
    } else if (running.length === 0) {
      state = mine.length ? c.red(mine[0]!.state) : c.dim("not started");
    } else if (running.some(row => row.health === "unhealthy")) {
      state = c.red("unhealthy");
    } else {
      state = c.green(running.some(row => row.health === "healthy") ? "healthy" : "running") + (service.replicas > 1 ? c.dim(` ×${running.length}`) : "");
    }
    lines.push([c.bold(service.name), c.dim(kindLabel(service)), state, address(service)]);
  }
  for (const bucket of local.buckets) {
    const storage = rows.find(row => row.service === STORAGE_KEY);
    lines.push([c.bold(bucket.name), c.dim("bucket"), storage?.state === "running" ? c.green("healthy") : c.red(storage?.state ?? "not started"), c.cyan(local.storage!.hostEndpoint)]);
  }
  out(table(lines));
  if (modes && Object.keys(modes).length) {
    heading("How an edit reaches each service");
    out(table(modeRows(modes).map(([name, mode, why]) => [c.bold(name!), mode === "production image" ? c.dim(mode) : c.green(mode!), c.dim(why!)])));
    if (modesFrom) out(c.dim(`  ${modesFrom}`));
  }
  const followLines = watching.followingLines(follower);
  if (followLines.length) out();
  for (const text of followLines) out(`  ${/FAILED/.test(text) ? c.red(text) : c.dim(text)}`);
}

// ---- check ---------------------------------------------------------------

/** The mode of each service of the Compose file last applied (src/compose.ts `appliedModes`). */
const modesOfApplied = (loaded: Loaded): string[] => Object.values(appliedModes(loaded.state.state.applied));

async function runCheck(flags: Flags): Promise<void> {
  requireDocker();
  const loaded = await load(flags);
  // With a daemon (the workspace path) a whole check is the daemon's own: the production set beside the dev servers
  // is what is probed, and its answer is what is recorded. Without one, or for part of a check, what is running is
  // probed from here, and the output says so: a service in dev mode is then its dev server, and nothing is verified.
  const asked = !flags.groups ? await requestServer(loaded.state.dir, "/run", { check: true }).catch(() => undefined) : undefined;
  const answer = (asked?.reply as { check?: { failures?: string[]; results?: CheckResult[]; fromRecord?: true; verifiedAt?: string; production?: { project: string; said: string[] } } } | undefined)?.check;
  const results: CheckResult[] = answer ? (answer.results ?? (answer.failures ?? ["the daemon's check gave no result"]).map(detail => ({ group: "Health" as const, ok: false, subject: "production", what: "start", target: "the production set", detail }))) : await check(loaded, flags.groups ? { groups: flags.groups } : {});
  const probed = answer
    ? `Probed by the daemon: ${answer.production ? `the production set ${answer.production.project}, beside the dev servers` : "this project's own containers, each on its image as built"}${answer.fromRecord ? ` (answered from the record of the check at ${answer.verifiedAt}: nothing has changed since)` : ""}.`
    : `Probed from here: the containers that are running${modesOfApplied(loaded).includes("dev") ? ", which are DEV SERVERS for the services in dev mode. Nothing is verified by this: the production image was not started" : ""}${flags.groups ? " (part of a check: the daemon was not asked)" : asked ? ` (the daemon ran no check: ${String((asked.reply as { error?: unknown; buildFailed?: unknown } | null)?.error ?? ((asked.reply as { buildFailed?: unknown } | null)?.buildFailed ? "the build of this generation failed" : "it gave no reason")).slice(0, 200)})` : serverMode() ? " (no daemon answered)" : ""}.`;
  // The machine's own facts (mounts, the guard) are read again with every check, and say when.
  feed.readMachine(loaded.state.dir, loaded.plan.slug);
  // The feed's last check is a whole one: part of a check is the caller's to show, with what it carries from earlier.
  if (flags.groups) feed.publish(loaded);
  else feed.publish(loaded, { checks: results });
  if (flags.json) {
    out(JSON.stringify(results, null, 2));
  } else {
    banner(loaded);
    for (const group of ["Reference", "Route", "Health", "Isolation"] as const) {
      const mine = results.filter(result => result.group === group);
      if (!mine.length) continue;
      heading(group === "Reference" ? "References (connected from inside the consuming container)" : group === "Route" ? "Public routes (requested through the local router)" : group === "Health" ? "Healthchecks" : "Isolation (the environment this sandbox was made in, tried from here)");
      out(table(mine.map(result => [result.ok ? sym.ok : sym.fail, c.bold(result.subject), result.what, sym.arrow, result.target, c.dim(result.detail)])));
    }
    out();
    out(c.dim(`  ${probed}`));
    for (const text of answer?.production?.said ?? []) out(c.dim(`  ${text}`));
    const failed = results.filter(result => !result.ok).length;
    out();
    out(failed ? c.red(`  ${failed} of ${results.length} checks failed`) : c.green(`  ${results.length} of ${results.length} checks passed`));
  }
  if (results.some(result => !result.ok)) process.exitCode = 1;
}

// ---- env -----------------------------------------------------------------

const ORIGIN_LABEL: Record<string, string> = {
  railway: "provided by Railway",
  database: "database variable",
  bucket: "bucket credential",
  config: "railway.ts",
  generated: "generated secret, kept in .railway/local",
  override: ".railway/local.env",
  environment: "the live environment",
  missing: "no local value",
};

async function env(flags: Flags): Promise<void> {
  const loaded = await load(flags);
  const name = flags.positional[0];
  const service = loaded.plan.services.find(candidate => candidate.name === name || candidate.key === name);
  if (!service) {
    throw new Error(`${name ? `No service named "${name}".` : "Which service?"} Services: ${loaded.plan.services.map(candidate => candidate.name).join(", ")}`);
  }
  if (flags.json) {
    out(JSON.stringify(Object.fromEntries(Object.entries(service.env).map(([key, entry]) => [key, flags.showValues ? entry : hide(entry)])), null, 2));
    return;
  }
  const order = ["config", "override", "missing", "generated", "database", "bucket", "railway"];
  const entries = Object.entries(service.env).sort(([a, x], [b, y]) => order.indexOf(x.origin) - order.indexOf(y.origin) || a.localeCompare(b));
  out(`${c.bold(service.name)}  ${sym.dot}  ${entries.length} variables`);
  out();
  out(
    table(
      entries.map(([key, entry]) => {
        const shown = flags.showValues ? entry.value : entry.masked ?? entry.value;
        const origin = entry.origin === "missing" ? c.yellow(ORIGIN_LABEL[entry.origin]!) : c.dim(ORIGIN_LABEL[entry.origin] ?? entry.origin);
        return [c.bold(key), shown.length > 78 ? `${shown.slice(0, 75)}…` : shown || c.dim('""'), origin + (entry.detail ? c.dim(` ${sym.arrow} `) + c.cyan(entry.detail) : "")];
      }),
    ),
  );
}

// ---- logs / run / down ---------------------------------------------------

async function logs(flags: Flags): Promise<void> {
  requireDocker();
  const { plan: local, compose } = await load(flags);
  const keys = flags.positional.map(name => local.services.find(service => service.name === name)?.key ?? name);
  const result = compose.run(["logs", "--tail", "200", ...(flags.follow ? ["-f"] : []), ...keys], { inherit: true });
  process.exitCode = result.status;
}

async function runCron(flags: Flags): Promise<void> {
  requireDocker();
  const { plan: local } = await load(flags);
  const name = flags.positional[0];
  const service = local.services.find(candidate => candidate.name === name || candidate.key === name);
  if (!service) throw new Error(`No service named "${name}".`);
  if (!service.cron) throw new Error(`${service.name} is not a cron service; it is already running.`);
  // A container found on the disk, not made by an apply: started only behind the same gate as the daemon's restart
  // supervisor (this machine's guard installed and read back by this process; decision copy-always-preparing).
  const guarded = await guardGate(async () => await ensureGuard(resolveAttached(Object.fromEntries(local.attached.map(entry => [entry.name, entry.host])))))();
  if (guarded !== true) throw new Error(`${service.name} was not started: ${guarded}`);
  out(`${sym.clock} ${c.bold(service.name)} ${c.dim(`(schedule ${service.cron}) running now`)}`);
  const started = performance.now();
  const result = spawnSync("docker", ["start", "-a", containerName(local, service.key)], { stdio: "inherit" });
  out(`${result.status === 0 ? sym.ok : sym.fail} ${c.bold(service.name)} ${c.dim(`exited ${result.status} in ${duration(performance.now() - started)}`)}`);
  process.exitCode = result.status ?? 1;
}

async function down(flags: Flags): Promise<void> {
  requireDocker();
  const loaded = await load(flags);
  const { plan: local, compose, state } = loaded;
  // First, so that nothing re-applies the project while it is being stopped.
  watching.stopFollowing(state.dir, undefined, "rlocal down");
  stopServer(state.dir);
  // A person taking the stack down ends a seal with it: the next `up` starts from nothing. (Not `closing`: that never ends.)
  if (lockOnDisk(join(state.dir, "workspace"), process.env.RAILWAY_SANDBOX_ID ?? "")?.lock !== "closing") rmSync(join(state.dir, "workspace", "lock.json"), { force: true });
  // Containers a freezing seal left frozen are thawed first: Compose stops them with their own signal like any other.
  await thawWorkload(local.slug, "");
  // The production set beside the dev servers, if one is up: its containers, its network and its volumes, always.
  await besideDown(local.slug, besideDeps(state.dir, local.slug));
  const result = compose.run(["down", "--remove-orphans", "--timeout", "5", ...(flags.volumes ? ["--volumes"] : [])]);
  if (result.status !== 0) throw new Error(result.stderr.trim());
  feed.publish(loaded, { phase: "stopped", containers: [] });
  // The last document is written: the refresher is stopped and waited for, so that nothing writes this project's
  // state after `down` has returned (whoever removes the directory next would find it made again).
  feed.stopRefresher(state.dir);
  if (flags.volumes) {
    // Also volumes of services that have since left the file.
    const left = spawnSync("docker", ["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${local.slug}`], { encoding: "utf8" });
    for (const volume of (left.stdout ?? "").split("\n").filter(Boolean)) spawnSync("docker", ["volume", "rm", volume], { stdio: "ignore" });
    state.state.applied = undefined;
    state.save();
  }
  out(`${sym.ok} ${c.bold(local.project)} stopped${flags.volumes ? c.dim(" and its volumes deleted") : c.dim(" (data kept; --volumes deletes it)")}`);
}

main().catch(error => {
  process.stderr.write(`${c.red("error")} ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
