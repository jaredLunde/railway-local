import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { COPY_BOOT_SHELL, HOLD_SHELL, RELEASE_SHELL } from "../src/isolation.ts";
import { sandboxCreateInput } from "../src/raildev.ts";
import { AUTO_TEMPLATE_SLICES, automaticSave, capturedUnderHold, renewalSaid, SAVE_HOLD_S, SAVE_HOLD_RENEW_MS, SAVE_HOLD_CEILING_MS, askedSizeWords, autoTemplateName, buildInputs, chooseStart, sliceStem, smallerSlices, supersededTemplates as evicted, touchWanted, framePolicy, lacksCredentialNames, loadForSandbox, noRoomError, packParts, readSaved, recordCredentialNames, SANDBOX_SIZES, signalFilter, smallerAfterNoRoom, stageSync, supersededTemplates, templateDataShell, templateRecordsShell, TEMPLATE_RECORDS, automaticSaveRefused, automaticNamed, templateRecordsUnread, templateStartRequest } from "../src/sandbox.ts";
import { StateDir } from "../src/state.ts";
import { checkCount, checkTold, factsOf, forkSplit, gitSound, jobsSaid, leftBehind, sameProcesses, sameStores, sealShown, splitTable, startedSaid } from "./harness/sweep-facts.ts";

// Offline: no sandbox, no network. The rules of `rlocal sandbox` that can be stated as functions, and the shell
// its one exec runs, run here against directories on this machine.

const REPO = join(import.meta.dirname, "..");
const temp = (prefix: string): string => realpathSync(mkdtempSync(join(tmpdir(), `${prefix}-`)));

/** A copy of launchpad/ as a checkout of its own (the IaC file finds the SDK through a symlink, as the harnesses' copies do). */
function checkout(): string {
  const project = join(temp("rlocal-sandbox-test"), "launchpad");
  const source = join(REPO, "launchpad");
  cpSync(source, project, { recursive: true, filter: from => !relative(source, from).startsWith(join(".railway", "local")) && !relative(source, from).startsWith("node_modules") });
  if (!existsSync(join(project, "node_modules"))) symlinkSync(join(REPO, "node_modules"), join(project, "node_modules"));
  return project;
}

// ---- the hard rule: a template-started sandbox is on the environment's data as it is now ------------------------

const ENVIRONMENT_VOLUMES = [{ volumeInstanceId: "vi-production-db", mountPath: "/data/db" }];
const base = { environmentId: "e", idleTimeoutMinutes: 60, domains: [{ prefix: "api", port: 8102 }], volumes: ENVIRONMENT_VOLUMES };

test("a sandbox started from an automatic template forks the environment's current volumes, exactly as a start from nothing does", () => {
  const cold = sandboxCreateInput(templateStartRequest(base));
  const fromTemplate = sandboxCreateInput(templateStartRequest(base, { name: "auto-launchpad-0123456789abcdef", explicit: false, templateData: false }));
  // The same volumes, by the environment's own volume instance ids, at the same paths: nothing of the data is the template's.
  assert.deepEqual(fromTemplate.volumes, cold.volumes);
  assert.deepEqual(fromTemplate.volumes, ENVIRONMENT_VOLUMES);
  assert.deepEqual(fromTemplate.template, { name: "auto-launchpad-0123456789abcdef" });
  // Everything else about the request is the cold start's.
  const { template: _template, ...rest } = fromTemplate;
  assert.deepEqual(rest, cold);
});

test("the template's own data is mounted only when it was asked for in so many words, or the template was named by the person", () => {
  const asked = sandboxCreateInput(templateStartRequest(base, { name: "auto-x-0123456789abcdef", explicit: false, templateData: true }));
  assert.equal("volumes" in asked, false);
  const named = sandboxCreateInput(templateStartRequest(base, { name: "pinned-posts", explicit: true, templateData: false }));
  assert.equal("volumes" in named, false);
  // And the request builder still refuses the two together unless the caller said the template holds no data.
  assert.throws(() => sandboxCreateInput({ environmentId: "e", template: "t", volumes: ENVIRONMENT_VOLUMES }), /carries the volumes it was saved with/);
});

test("an automatic template that carries data is never started from by default: the start is cold, and says why", () => {
  const name = "auto-launchpad-0123456789abcdef";
  const withData = [{ name, volumeMountPaths: ["/data/db"] }];
  const without = [{ name, volumeMountPaths: [] }];
  const cold = chooseStart({ automatic: name, listed: withData, wantsVolumes: true, templateData: false });
  assert.equal(cold.path, "cold");
  assert.match((cold as { reason: string }).reason, /data as it was when it was saved/);
  // Even a sandbox that asks for no volumes does not get a disk that would mount stale data.
  assert.equal(chooseStart({ automatic: name, listed: withData, wantsVolumes: false, templateData: false }).path, "cold");
  assert.deepEqual(chooseStart({ automatic: name, listed: withData, wantsVolumes: true, templateData: true }), { path: "automatic-template", template: name, data: "template" });
  assert.deepEqual(chooseStart({ automatic: name, listed: without, wantsVolumes: true, templateData: false }), { path: "automatic-template", template: name, data: "environment" });
  assert.deepEqual(chooseStart({ automatic: name, listed: without, wantsVolumes: false, templateData: false }), { path: "automatic-template", template: name, data: "none" });
  // A template under another name (other build inputs) is ignored; the opt-out starts from nothing without a word.
  assert.equal(chooseStart({ automatic: name, listed: [{ name: "auto-launchpad-ffffffffffffffff", volumeMountPaths: [] }], wantsVolumes: true, templateData: false }).path, "cold");
  assert.deepEqual(chooseStart({ automatic: undefined, listed: without, wantsVolumes: true, templateData: false }), { path: "cold" });
});

// ---- what an automatic template is keyed on -----------------------------------------------------------------------

test("an automatic template's name follows what decides the built images, not ordinary source", () => {
  const project = checkout();
  const name = (args = ["--only", "web,api"], volumes = ["db"]) => autoTemplateName(loadForSandbox({ cwd: project }), args, volumes);
  const first = name();
  assert.match(first, /^auto-launchpad-[0-9a-f]{8}-[0-9a-f]{8}$/);
  assert.equal(name(), first);
  // Ordinary source, a mount and --no-watch change nothing.
  appendFileSync(join(project, "apps", "api", "src", "index.ts"), "\n// an edit\n");
  assert.equal(name(["--mount", "db=/data/db", "--only", "web,api", "--no-watch"]), first);
  // The slice and the volumes do.
  assert.notEqual(name(["--only", "api"]), first);
  assert.notEqual(name(["--only", "web,api"], []), first);
  // A dependency manifest does.
  const manifest = join(project, "apps", "api", "package.json");
  const before = readFileSync(manifest, "utf8");
  writeFileSync(manifest, before.replace(/\}\s*$/, ', "x-changed": true }\n'));
  const afterManifest = name();
  assert.notEqual(afterManifest, first);
  writeFileSync(manifest, before);
  assert.equal(name(), first);
  // A Dockerfile in a build context does.
  writeFileSync(join(project, "apps", "web", "Dockerfile.extra"), "FROM scratch\n");
  assert.notEqual(name(), first);
  // The Railway file's own services do (here: the api's build command).
  const lines = buildInputs(loadForSandbox({ cwd: project }).evaluated.project, project, "launchpad", ["--only", "web,api"], ["db"]);
  assert.ok(lines.some(line => /^service api railpack context apps\/api/.test(line)), lines.join("\n"));
  assert.ok(lines.some(line => /^service db image /.test(line)));
  assert.ok(lines.some(line => /^file apps\/api\/package\.json [0-9a-f]{64}$/.test(line)));
  assert.ok(!lines.some(line => /src\/index\.ts/.test(line)));
});

test("an automatic template's name says its slice apart from its inputs", () => {
  const project = checkout();
  const name = (args = ["--only", "web,api"], volumes = ["db"]) => autoTemplateName(loadForSandbox({ cwd: project }), args, volumes);
  const parts = (value: string) => /^auto-launchpad-([0-9a-f]{8})-([0-9a-f]{8})$/.exec(value)!.slice(1);
  const [slice, inputs] = parts(name());
  // Another slice of the same files: the slice part differs (the inputs part may, since other services are built).
  assert.notEqual(parts(name(["--only", "api"]))[0], slice);
  assert.notEqual(parts(name(["--only", "web,api"], []))[0], slice);
  // A dependency file of the same slice: the same slice part, other inputs.
  const manifest = join(project, "apps", "api", "package.json");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace(/\}\s*$/, ', "x-changed": true }\n'));
  assert.deepEqual([parts(name())[0], parts(name())[1] === inputs], [slice, false]);
});

test("with no template of exactly these inputs, the latest data-less one of the same slice is started from; never another slice's, another project's, or an old one", () => {
  const now = new Date("2026-12-06T12:00:00Z");
  const at = (name: string, daysAgo: number, volumeMountPaths: string[] = []) => ({ name, createdAt: new Date(now.getTime() - daysAgo * 24 * 3600_000).toISOString(), volumeMountPaths });
  const automatic = "auto-launchpad-aaaaaaaa-11111111";
  const choose = (listed: ReturnType<typeof at>[]) => chooseStart({ automatic, listed, wantsVolumes: true, templateData: false, nearest: true, now });
  // Without the switch: exact or nothing.
  assert.equal(chooseStart({ automatic, listed: [at("auto-launchpad-aaaaaaaa-22222222", 0)], wantsVolumes: true, templateData: false, now }).path, "cold");
  // Exact wins and is not called nearest.
  assert.deepEqual(choose([at("auto-launchpad-aaaaaaaa-22222222", 0), at(automatic, 3)]), { path: "automatic-template", template: automatic, data: "environment" });
  // Else the latest of the slice.
  assert.deepEqual(choose([at("auto-launchpad-aaaaaaaa-22222222", 2), at("auto-launchpad-aaaaaaaa-33333333", 1)]), { path: "automatic-template", template: "auto-launchpad-aaaaaaaa-33333333", data: "environment", nearest: true });
  // Not another slice, another project whose name begins the same, a person's template, a one-part name, one with data, or one past the age.
  for (const other of [at("auto-launchpad-bbbbbbbb-11111111", 0), at("auto-launchpad-app-aaaaaaaa-22222222", 0), at("pinned-posts", 0), at("auto-launchpad-aaaaaaaa11111111", 0), at("auto-launchpad-aaaaaaaa-22222222", 0, ["/data/db"]), at("auto-launchpad-aaaaaaaa-22222222", 15)]) {
    assert.deepEqual(choose([other]), { path: "cold", reason: "nothing built for this slice is saved yet", saves: automatic }, other.name);
  }
});

test("a new automatic template replaces the others of its slice; each other slice keeps its latest, within a cap and an age", () => {
  const now = new Date("2026-12-06T12:00:00Z");
  const at = (name: string, daysAgo: number) => ({ name, createdAt: new Date(now.getTime() - daysAgo * 24 * 3600_000).toISOString() });
  const keep = "auto-launchpad-aaaaaaaa-11111111";
  const gone = (listed: Array<{ name: string; createdAt: string }>) => supersededTemplates(listed, "launchpad", keep, now).sort();
  // Its own slice: every other one goes. Another slice: untouched. Not rlocal's, or another project's: never.
  assert.deepEqual(gone([at(keep, 0), at("auto-launchpad-aaaaaaaa-22222222", 1), at("auto-launchpad-bbbbbbbb-11111111", 1), at("auto-launchpad-app-aaaaaaaa-22222222", 1), at("auto-other-aaaaaaaa-22222222", 1), at("pinned-posts", 1), at("auto-launchpad-mine", 1)]), ["auto-launchpad-aaaaaaaa-22222222"]);
  // Another slice keeps only its latest.
  assert.deepEqual(gone([at("auto-launchpad-bbbbbbbb-11111111", 2), at("auto-launchpad-bbbbbbbb-22222222", 1)]), ["auto-launchpad-bbbbbbbb-11111111"]);
  // The cap (eight slices): the new one and the seven other slices with the latest dates; the eighth other goes.
  const others = ["b", "c", "d", "e", "f", "0", "1", "2"].map((digit, index) => at(`auto-launchpad-${digit.repeat(8)}-11111111`, index === 1 ? 9 : index + 1));
  assert.deepEqual(gone(others), ["auto-launchpad-cccccccc-11111111"]);
  assert.deepEqual(gone(others.filter(entry => !entry.name.includes("-bbbbbbbb-"))), [], "seven others and the new one are eight");
  // The age.
  assert.deepEqual(gone([at("auto-launchpad-bbbbbbbb-11111111", 15), at("auto-launchpad-cccccccc-11111111", 13)]), ["auto-launchpad-bbbbbbbb-11111111"]);
  // The earlier one-part names are asked for by no start any more.
  assert.deepEqual(gone([at("auto-launchpad-ffffffffffffffff", 0)]), ["auto-launchpad-ffffffffffffffff"]);
});

test("a start from a named save never writes over the workspace its disk carries; the checkout's code goes in only when the disk has none", async () => {
  const { workspaceOnStart, seedIfNone } = await import("../src/sandbox.ts");
  // A template a person named, a capture, a resume: the workspace is inherited as it lies, uncommitted work included.
  assert.equal(workspaceOnStart({ workspace: true, named: true, capture: false }), "inherit");
  assert.equal(workspaceOnStart({ workspace: true, named: false, capture: true }), "inherit");
  // From nothing, or from an automatic template (a disk taken for its images): the checkout's seed.
  assert.equal(workspaceOnStart({ workspace: true, named: false, capture: false }), "seed");
  // Off the workspace path there is no repository in the sandbox to speak of.
  assert.equal(workspaceOnStart({ workspace: false, named: true, capture: false }), "none");
  // Seeded after all only on the disk's own word that it holds no workspace; no other refusal does it.
  assert.equal(seedIfNone("failed this copy holds no seeded workspace"), true);
  assert.equal(seedIfNone("stale template"), false);
  assert.equal(seedIfNone("failed the copy could not be made ready (its daemon says which step)"), false);
  assert.equal(seedIfNone(undefined), false);
});

test("a start from an automatic template empties the data stores its disk carries, before anything starts", () => {
  const shell = templateDataShell("launchpad");
  assert.match(shell, /docker volume ls -q --filter '?label=com\.docker\.compose\.project=launchpad'? /);
  assert.ok(shell.indexOf("docker rm -f") < shell.indexOf("docker volume rm"), "a volume in use cannot be removed: its containers go first");
  assert.match(shell, /data cleared=\$n/);
  assert.match(shell, /data kept=\$v/);
});

// ---- one exec carries everything --------------------------------------------------------------------------------

test("marked lines are taken out of the stream wherever the chunks break, and nothing else is held back", () => {
  const shown: string[] = [];
  const signals: string[] = [];
  const feed = signalFilter(text => shown.push(text), line => signals.push(line));
  feed("building\n\u001esize 4 79");
  feed("61\n\u001estag");
  feed("ed\r\nReady in 3s");
  feed("\n\u001estale tool\n");
  feed("half a line");
  feed.flush();
  assert.deepEqual(signals, ["size 4 7961", "staged", "stale tool"]);
  assert.equal(shown.join(""), "building\nReady in 3s\nhalf a line");
  assert.equal(shown[0], "building\n");
});

test("the parts of an exec's stdin are a tar any tar reads, mode 0600", () => {
  const archive = packParts([{ name: "snapshot.json.gz", data: Buffer.from("secret-ish") }, { name: "tool.tgz", data: Buffer.alloc(1500, 7) }]);
  const into = temp("rlocal-parts");
  const extracted = spawnSync("tar", ["-xvf", "-", "-C", into], { input: archive, encoding: "utf8" });
  assert.equal(extracted.status, 0, extracted.stderr);
  assert.equal(readFileSync(join(into, "snapshot.json.gz"), "utf8"), "secret-ish");
  assert.equal(readFileSync(join(into, "tool.tgz")).length, 1500);
  assert.match(spawnSync("ls", ["-l", join(into, "snapshot.json.gz")], { encoding: "utf8" }).stdout, /^-rw-------/);
  assert.throws(() => packParts([{ name: "../x", data: Buffer.alloc(0) }]), /cannot name a part/);
});

/** Runs a staged sync's script as the sandbox would: the part unpacked into $IN, `remote` a directory here. */
function runStaged(staged: ReturnType<typeof stageSync>): { status: number; output: string } {
  const incoming = temp("rlocal-in");
  if (staged.part) writeFileSync(join(incoming, staged.part.name), staged.part.data);
  const ran = spawnSync("sh", ["-c", staged.script], { env: { ...process.env, IN: incoming }, encoding: "utf8" });
  return { status: ran.status ?? 1, output: `${ran.stdout}${ran.stderr}` };
}

test("a sync sends the whole tree once, then only what changed, and refuses (touching nothing) when the sandbox holds something else", () => {
  const local = temp("rlocal-local");
  const remote = join(temp("rlocal-remote"), "work");
  const loaded = { state: new StateDir(temp("rlocal-state")) };
  writeFileSync(join(local, "a.txt"), "one\n");
  writeFileSync(join(local, "b.txt"), "two\n");

  const first = stageSync(loaded, "box-1", "project", local, remote, []);
  assert.equal(first.full, true);
  assert.equal(runStaged(first).status, 0);
  first.commit();
  assert.equal(readFileSync(join(remote, "a.txt"), "utf8"), "one\n");

  // Nothing changed: nothing is sent, and the script only checks the marker.
  const same = stageSync(loaded, "box-1", "project", local, remote, []);
  assert.equal(same.part, undefined);
  assert.equal(same.sent + same.removed, 0);
  assert.equal(runStaged(same).status, 0);

  // A copy of the machine (a fork) holds what its source held: recorded as such, it needs nothing either.
  const state = JSON.parse(readFileSync(loaded.state.path("sandbox.sync.json"), "utf8"));
  state["fork-1"] = state["box-1"];
  writeFileSync(loaded.state.path("sandbox.sync.json"), JSON.stringify(state));
  const fork = stageSync(loaded, "fork-1", "project", local, remote, []);
  assert.equal(fork.part, undefined);
  assert.equal(runStaged(fork).status, 0);

  // One file changed, one removed: only that travels.
  writeFileSync(join(local, "a.txt"), "one, edited\n");
  spawnSync("rm", [join(local, "b.txt")]);
  const delta = stageSync(loaded, "box-1", "project", local, remote, []);
  assert.equal(delta.full, false);
  assert.deepEqual([delta.sent, delta.removed], [1, 1]);

  // The sandbox turns out to hold something else (its marker differs): the script says so, exits 42 and changes nothing.
  mkdirSync(join(remote, ".railway", "local"), { recursive: true });
  writeFileSync(join(remote, ".rlocal-sync"), "something-else");
  const refused = runStaged(delta);
  assert.equal(refused.status, 42);
  assert.match(refused.output, /\u001estale project/);
  assert.equal(readFileSync(join(remote, "a.txt"), "utf8"), "one\n");
  assert.equal(existsSync(join(remote, "b.txt")), true);

  assert.match(refused.output, /\u001eheld project something-else/, "it says which tree it holds");

  // The sandbox already holds exactly this tree, though this checkout's record says otherwise (another checkout of
  // the same code sent it): nothing is refused and nothing is changed, by the tree's digest.
  const twin = join(temp("rlocal-remote"), "work");
  const other = { state: new StateDir(temp("rlocal-state")) };
  const theirs = stageSync(other, "box-1", "project", local, twin, []);
  assert.equal(runStaged(theirs).status, 0);
  const before = readFileSync(join(twin, ".rlocal-sync"), "utf8");
  const record = JSON.parse(readFileSync(loaded.state.path("sandbox.sync.json"), "utf8"));
  record["box-1"][twin] = record["box-1"][remote]; // what this checkout believes is there: the tree before the edit
  writeFileSync(loaded.state.path("sandbox.sync.json"), JSON.stringify(record));
  const mineThere = stageSync(loaded, "box-1", "project", local, twin, []);
  assert.equal(mineThere.full, false);
  assert.equal(runStaged(mineThere).status, 0, "the same tree was refused because this checkout's record was old");
  assert.equal(readFileSync(join(twin, ".rlocal-sync"), "utf8"), before);
  assert.equal(readFileSync(join(twin, "a.txt"), "utf8"), "one, edited\n");
  // And a checkout with no record of the sandbox at all: the whole tree is staged, and left unpacked when it is there already.
  writeFileSync(join(twin, "kept-by-the-sandbox.txt"), "not in any tree\n");
  const fresh = stageSync({ state: new StateDir(temp("rlocal-state")) }, "box-1", "project", local, twin, []);
  assert.equal(fresh.full, true);
  const left = runStaged(fresh);
  assert.equal(left.status, 0);
  assert.match(left.output, /\u001esame project/);
  assert.equal(existsSync(join(twin, "kept-by-the-sandbox.txt")), true, "a tree that was already this one was replaced");

  // The whole tree is then staged instead, and rlocal's state inside (.railway/local) survives it.
  writeFileSync(join(remote, ".railway", "local", "state.json"), "{}");
  const whole = stageSync(loaded, "box-1", "project", local, remote, [], true);
  assert.equal(whole.full, true);
  assert.equal(runStaged(whole).status, 0);
  assert.equal(readFileSync(join(remote, "a.txt"), "utf8"), "one, edited\n");
  assert.equal(existsSync(join(remote, "b.txt")), false);
  assert.equal(readFileSync(join(remote, ".railway", "local", "state.json"), "utf8"), "{}");
});

// ---- previews ----------------------------------------------------------------------------------------------------

test("an app's own word on frames is read from its headers", () => {
  assert.equal(framePolicy(["HTTP/2 200", "content-security-policy: default-src 'self'; frame-ancestors 'none'", "X-Frame-Options: DENY"]), "frame-ancestors 'none' and X-Frame-Options: DENY");
  assert.equal(framePolicy(["HTTP/2 200", "content-type: text/html"]), "");
});

// ---- copies of a machine: nothing runs before the guard -------------------------------------------------------------

/**
 * A machine as far as the hold, release and boot-check fragments can tell: a stand-in `docker` (containers are files:
 * `<id>.policy` holds "name max", `<id>.running` "true" or "false") and a stand-in `nft` (the guard is in the kernel
 * when the file `guard` exists). `boot()` is what a copy of the disk does when it starts: everything that was running
 * is down, and the engine starts again exactly the containers whose restart policy says so.
 */
function machine(containers: Record<string, { policy: string; max?: number; running: boolean }>) {
  const dir = temp("rlocal-machine");
  const bin = join(dir, "bin");
  const state = join(dir, "docker");
  mkdirSync(bin);
  mkdirSync(state);
  for (const [id, container] of Object.entries(containers)) {
    writeFileSync(join(state, `${id}.policy`), `${container.policy} ${container.max ?? 0}`);
    writeFileSync(join(state, `${id}.running`), String(container.running));
  }
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
D=${state}
ids() { for f in "$D"/*.policy; do [ -e "$f" ] && basename "$f" .policy; done; }
case "$1" in
  ps) if [ "$2" = "-aq" ]; then ids; else for i in $(ids); do [ "$(cat "$D/$i.running")" = true ] || continue; case "$3 $i" in "--filter railway-router"|" "*) echo "$i" ;; esac; done; fi; exit 0 ;;
  inspect) fmt="$3"; shift 3; for i in "$@"; do [ -e "$D/$i.policy" ] || exit 1; case "$fmt" in *RestartPolicy*) echo "$i $(cat "$D/$i.policy") $(cat "$D/$i.running")" ;; *ExitCode*) cat "$D/$i.code" 2>/dev/null || echo 0 ;; *) cat "$D/$i.running"; echo ;; esac; done ;;
  events) for a in "$@"; do case "$a" in container=*) i="\${a#container=}" ;; esac; done; [ -e "$D/$i.asked" ] && echo stop; exit 0 ;;
  update) how="\${2#--restart=}"; shift 2; for i in "$@"; do case "$how" in *:*) echo "\${how%%:*} \${how##*:}" > "$D/$i.policy" ;; *) echo "$how 0" > "$D/$i.policy" ;; esac; echo "$i"; done ;;
  start) echo true > "$D/$2.running" ;;
  stop) shift 3; for i in "$@"; do echo false > "$D/$i.running"; echo 0 > "$D/$i.code"; : > "$D/$i.asked"; done ;;
  *) exit 2 ;;
esac
`,
  );
  writeFileSync(join(bin, "nft"), `#!/bin/sh\n[ -e ${join(dir, "guard")} ]\n`);
  chmodSync(join(bin, "docker"), 0o755);
  chmodSync(join(bin, "nft"), 0o755);
  const read = (id: string) => ({ policy: readFileSync(join(state, `${id}.policy`), "utf8").trim(), running: readFileSync(join(state, `${id}.running`), "utf8").trim() === "true" });
  const ids = () => readdirSync(state).filter(name => name.endsWith(".policy")).map(name => name.slice(0, -7)).sort();
  return {
    dir,
    run: (script: string) => {
      const ran = spawnSync("sh", ["-c", script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RLOCAL_HELD: join(dir, "held") }, encoding: "utf8" });
      return { status: ran.status ?? 1, output: `${ran.stdout}${ran.stderr}`.trim() };
    },
    read,
    all: () => Object.fromEntries(ids().map(id => [id, read(id)])),
    running: () => ids().filter(id => read(id).running),
    /** A copy of this machine's disk, booted: the engine restarts what the disk says to restart; the kernel holds no guard. */
    copy: () => {
      const twin = machine(Object.fromEntries(ids().map(id => {
        const [policy, max] = read(id).policy.split(" ");
        return [id, { policy: policy!, max: Number(max), running: read(id).running && policy !== "no" }];
      })));
      if (existsSync(join(dir, "held"))) cpSync(join(dir, "held"), join(twin.dir, "held"));
      return twin;
    },
    guardOn: () => writeFileSync(join(dir, "guard"), ""),
    /** The container's process dies by itself, with this exit code. Nobody asked. */
    crash: (id: string, code = 1) => {
      writeFileSync(join(state, `${id}.running`), "false");
      writeFileSync(join(state, `${id}.code`), String(code));
    },
  };
}

const SLICE = { db: { policy: "on-failure", running: true }, web: { policy: "on-failure", max: 10, running: true }, api: { policy: "always", running: true }, migrate: { policy: "no", running: false } };

test("the window this closes: a copy of a running sandbox's disk, taken as it is, starts its containers with no guard in the kernel", () => {
  const source = machine(SLICE);
  assert.deepEqual(source.copy().running(), ["api", "db", "web"]);
});

test("a copy taken under a hold boots with nothing running, and nothing runs in it before the guard", () => {
  const source = machine(SLICE);
  const before = source.all();
  assert.equal(source.run(HOLD_SHELL).status, 0);
  // Held: the disk tells the engine to restart nothing; what runs keeps running.
  assert.ok(Object.values(source.all()).every(container => container.policy === "no 0"));
  assert.deepEqual(source.running(), ["api", "db", "web"]);

  const copy = source.copy();
  assert.deepEqual(copy.running(), [], "a container ran in the copy before the guard was installed");
  // The copy's first exec: says what it found, puts the policies back, starts nothing.
  const booted = copy.run(COPY_BOOT_SHELL);
  assert.equal(booted.status, 0, booted.output);
  assert.equal(booted.output.split("\n").at(-1), "guard=off running=0 stopped=0 router=0");
  assert.deepEqual(copy.running(), [], "putting the restart policies back started a container, before the guard");
  assert.deepEqual(Object.fromEntries(Object.entries(copy.all()).map(([id, container]) => [id, container.policy])), Object.fromEntries(Object.entries(before).map(([id, container]) => [id, container.policy])));
  assert.equal(existsSync(join(copy.dir, "held")), false);

  // The source, once the copy is taken: exactly as it was.
  assert.equal(source.run(RELEASE_SHELL).status, 0);
  assert.deepEqual(source.all(), before);
  assert.equal(existsSync(join(source.dir, "held")), false);
});

test("a container that dies in the source while it is held is started again on release, as its policy would have", () => {
  const source = machine(SLICE);
  source.run(HOLD_SHELL);
  source.crash("web");
  source.run(RELEASE_SHELL);
  assert.deepEqual(source.running(), ["api", "db", "web"]);
  assert.equal(source.read("web").policy, "on-failure 10");
  // One that was not running when held is not started.
  assert.equal(source.read("migrate").running, false);
});

test("a container somebody stopped while the source was held stays stopped: release restores what the hold changed, nothing else", () => {
  const source = machine(SLICE);
  source.run(HOLD_SHELL);
  // What the isolation harness does while an automatic template is being captured: stop the sandbox's own api.
  assert.equal(source.run("docker stop -t 0 api").status, 0);
  // And a service that exits 0 by itself: its on-failure policy would not have restarted it either.
  source.crash("web", 0);
  source.run(RELEASE_SHELL);
  assert.equal(source.read("api").running, false, "release started a container that was stopped on purpose");
  assert.equal(source.read("web").running, false, "release started a container that exited cleanly under on-failure");
  assert.deepEqual(source.running(), ["db"]);
  // Their policies are back all the same.
  assert.equal(source.read("api").policy, "always 0");
  assert.equal(source.read("web").policy, "on-failure 10");
});

test("two copies in flight: the source stays held until the last one is taken", () => {
  const source = machine(SLICE);
  source.run(HOLD_SHELL);
  source.run(HOLD_SHELL);
  source.run(RELEASE_SHELL);
  assert.ok(Object.values(source.all()).every(container => container.policy === "no 0"), "the first release put the policies back while another copy was still in flight");
  assert.deepEqual(source.copy().running(), []);
  source.run(RELEASE_SHELL);
  assert.equal(source.read("api").policy, "always 0");
  assert.equal(source.read("web").policy, "on-failure 10");
});

test("a copy that was NOT taken under a hold: its containers are stopped by the first exec, and only start again under the guard", () => {
  const copy = machine(SLICE).copy();
  assert.deepEqual(copy.running(), ["api", "db", "web"]);
  const booted = copy.run(COPY_BOOT_SHELL);
  assert.equal(booted.output.split("\n").at(-1), "guard=off running=3 stopped=3 router=0");
  assert.deepEqual(copy.running(), []);
  // Their policies are as they were, for when `rlocal up` starts them.
  assert.equal(copy.read("web").policy, "on-failure 10");
  assert.equal(copy.read("api").policy, "always 0");
  // A machine whose guard is already in the kernel is left alone.
  const guarded = machine(SLICE);
  guarded.guardOn();
  assert.equal(guarded.run(COPY_BOOT_SHELL).output.split("\n").at(-1), "guard=on running=3 stopped=0 router=0");
  assert.deepEqual(guarded.running(), ["api", "db", "web"]);
});

test("a copy taken under a seal boots with rlocal's router and no workload: the router is counted apart and left running", () => {
  // The workspace path's seal stops every container but the router (it holds requests meanwhile), so the copy boots with it.
  const copy = machine({ "railway-router": { policy: "always", running: true }, db: { policy: "on-failure", running: false }, api: { policy: "always", running: false } }).copy();
  assert.deepEqual(copy.running(), ["railway-router"], "the premise: the engine restarts the router in the copy");
  const booted = copy.run(COPY_BOOT_SHELL);
  assert.equal(booted.output.split("\n").at(-1), "guard=off running=0 stopped=0 router=1");
  assert.deepEqual(copy.running(), ["railway-router"]);
  // Workload that does run beside it with no guard is stopped; the router is not.
  const loose = machine({ "railway-router": { policy: "always", running: true }, api: { policy: "always", running: true } }).copy();
  assert.equal(loose.run(COPY_BOOT_SHELL).output.split("\n").at(-1), "guard=off running=1 stopped=1 router=1");
  assert.deepEqual(loose.running(), ["railway-router"]);
});

test("the guard after a fork or a template boots: on a disk copied under the hold no restored container starts before the guard is back; on one copied another way the first exec stops those that did", () => {
  // The window (docs/ARCHITECTURE.md, I4): the guard is in the kernel and a copy of the disk boots without it.
  // A fork's and a template's source is held while its disk is copied, so the engine in the copy restores nothing.
  const source = machine(SLICE);
  assert.equal(source.run(HOLD_SHELL).status, 0);
  const held = source.copy();
  assert.deepEqual(held.running(), [], "a container restored from the disk ran in the copy, and no guard is in its kernel");
  assert.equal(held.run(COPY_BOOT_SHELL).output.split("\n").at(-1), "guard=off running=0 stopped=0 router=0");
  assert.deepEqual(held.running(), [], "the copy's first exec started a container before the guard");
  // A disk copied some other way: the engine does restore them, and the copy's first exec stops every one. They stay
  // down until `rlocal up` there, which installs the guard before it starts anything (test/architecture.test.ts).
  const loose = machine(SLICE).copy();
  assert.deepEqual(loose.running(), ["api", "db", "web"]);
  assert.equal(loose.run(COPY_BOOT_SHELL).output.split("\n").at(-1), "guard=off running=3 stopped=3 router=0");
  assert.deepEqual(loose.running(), []);
  // That exec is the first thing rlocal runs in a machine started from a template and in every fork, and each copy is
  // taken under the daemon's seal (a fork, a named save) or between the hold and the release (an automatic save).
  const client = readFileSync(join(REPO, "src", "sandbox.ts"), "utf8");
  assert.match(client, /const BOOT_STATE = `[^\n]*\$\{COPY_BOOT_SHELL\}/);
  assert.match(client, /function templateChecks\([\s\S]{0,900}?BOOT_STATE,\n\s*\];/, "a start from a template runs the boot check before anything else is sent");
  assert.match(client, /handedFrom: source\.id,[\s\S]{0,600}?before: \{[^\n]*scripts: \[DOCKER_WAIT,[^\n]*BOOT_STATE\] \}/, "a fork's start runs the boot check first");
  assert.match(client, /const held = await connectionTo\(targetOf\(source, slug\)\)\.request<[^\n]*>\("\/seal",/, "a fork's copies are taken under the seal");
  assert.doesNotMatch(client, /execIn\(cwd, source, (HOLD|RELEASE)_SHELL,/, "no fork is taken under the old hold");
  assert.match(client, /execIn\(cwd, box, RELEASE_SHELL,/, "an automatic save still lifts its hold");
});

// ---- resume by name: which of the three cases applies (docs/design/workspace.md 5.3) ---------------------------

test("resume returns to the code as it was left: a running sandbox first, else its capture or save, else the refs it exported; a shared name is never guessed", async () => {
  const { chooseResume } = await import("../src/sandbox.ts");
  const live = [{ id: "aaaaaaaa-0000-0000-0000-000000000001", name: "app-1f2e", status: "RUNNING" }, { id: "bbbbbbbb-0000-0000-0000-000000000002", name: "app-gone", status: "DESTROYING" }];
  const capture = (key: string, from: string, name: string, at: string, extra: Record<string, unknown> = {}) => ({ key, createdAt: at, sourceSandboxId: from, sourceSandboxName: name, volumeMountPaths: [] as string[], ...extra });
  const captures = [
    capture("teardown.bbbbbbbb-0000-0000-0000-000000000002", "bbbbbbbb-0000-0000-0000-000000000002", "app-gone", "2026-12-05T10:00:00Z", { teardownPrepare: "timed_out" }),
    capture("teardown.cccccccc-0000-0000-0000-000000000003", "cccccccc-0000-0000-0000-000000000003", "app-twice", "2026-12-04T10:00:00Z"),
    capture("teardown.dddddddd-0000-0000-0000-000000000004", "dddddddd-0000-0000-0000-000000000004", "app-twice", "2026-12-05T09:00:00Z"),
    capture("app-saved.eeeeeeee", "eeeeeeee-0000-0000-0000-000000000005", "app-saved", "2026-12-05T08:00:00Z", { volumeMountPaths: ["/data/db"] }),
  ];
  const refs = [
    { ref: "refs/remotes/rlocal-ffffffff/app-old", commit: "1".repeat(40) },
    { ref: "refs/rlocal/ffffffff/wip/app-old", commit: "2".repeat(40) },
    { ref: "refs/remotes/origin/main", commit: "3".repeat(40) },
  ];
  // 1. Still running: the same sandbox, whatever captures exist.
  assert.deepEqual(chooseResume("app-1f2e", live, captures, refs), { how: "running", id: live[0]!.id, name: "app-1f2e" });
  assert.equal(chooseResume(live[0]!.id, live, captures, refs).how, "running", "by id too");
  // 2. Gone (a sandbox being destroyed is gone): its capture, with how its teardown step ended; a save may carry data.
  assert.deepEqual(chooseResume("app-gone", live, captures, refs), { how: "capture", key: captures[0]!.key, from: "bbbbbbbb-0000-0000-0000-000000000002", name: "app-gone", capturedAt: "2026-12-05T10:00:00Z", kind: "teardown", prepare: "timed_out", withData: false });
  const saved = chooseResume("app-saved", live, captures, refs);
  assert.deepEqual([saved.how, (saved as { kind?: string }).kind, (saved as { withData?: boolean }).withData], ["capture", "save", true]);
  // Two destroyed sandboxes shared a name: listed newest first, not guessed; the id says which.
  const twice = chooseResume("app-twice", live, captures, refs);
  assert.equal(twice.how, "ambiguous");
  assert.deepEqual((twice as { candidates: Array<{ from: string }> }).candidates.map(each => each.from.slice(0, 8)), ["dddddddd", "cccccccc"]);
  assert.equal(chooseResume("cccccccc-0000-0000-0000-000000000003", live, captures, refs).how, "capture");
  // 3. Only what was exported into this repository: the branch, with its work in progress.
  assert.deepEqual(chooseResume("app-old", live, captures, refs), { how: "refs", id8: "ffffffff", branch: "app-old", commit: "1".repeat(40), wip: "2".repeat(40) });
  assert.equal(chooseResume("main", live, captures, refs).how, "nothing", "a branch of the user's own remote is not a sandbox's");
  assert.equal(chooseResume("never-was", live, captures, refs).how, "nothing");
});

test("W13: a sandbox's identity is the platform's: it is created with a name, asks for a capture on teardown, and its workspace branch is that name", async () => {
  const { sandboxCreateInput } = await import("../src/raildev.ts");
  const { sandboxName, workBranch } = await import("../src/sandbox.ts");
  const name = sandboxName("Launch Pad!");
  assert.match(name, /^Launch-Pad--[0-9a-f]{4}$/);
  assert.notEqual(sandboxName("launchpad"), sandboxName("launchpad"), "two sandboxes of one project get two names");
  const input = sandboxCreateInput({ environmentId: "env", name, captureOnTeardown: true });
  assert.deepEqual([input.name, input.captureOnTeardown], [name, true]);
  assert.equal("name" in sandboxCreateInput({ environmentId: "env" }), false, "the old path asks for neither");
  assert.equal(workBranch({ id: "0a1b2c3d-1111", name }), name);
  assert.equal(workBranch({ id: "0a1b2c3d-1111" }), "rlocal-0a1b2c3d");
});

test("attachById: a caller that holds the sandbox's id attaches with one read of the sandbox's own record and no query of the platform", async () => {
  const { attachById } = await import("../src/sandbox.ts");
  const reads: string[] = [];
  const record = (body: Record<string, unknown>) => async (target: { sandboxId: string; environmentId: string }, path: string) => {
    reads.push(`${target.environmentId}/${target.sandboxId}:${path}`);
    return Buffer.from(JSON.stringify(body));
  };
  // No token is held and nothing is mocked but the read: a query of the platform would throw here.
  const attached = await attachById("env-1", "aaaaaaaa-0000-0000-0000-000000000001", "app-1f2e", record({ projectDir: "/work/app", branch: "app-1f2e", target: { host: "laptop", path: "/code/app" } }));
  assert.deepEqual(attached, { target: { sandboxId: "aaaaaaaa-0000-0000-0000-000000000001", environmentId: "env-1", projectDir: "/work/app" }, name: "app-1f2e", branch: "app-1f2e", seededFrom: { host: "laptop", path: "/code/app" } });
  assert.deepEqual(reads, ["env-1/aaaaaaaa-0000-0000-0000-000000000001:/work/.rlocal/seed.json"]);
  // With no name, the id names it; a sandbox that was not seeded on this path is refused by that name.
  assert.equal((await attachById("env-1", "bbbb", undefined, record({ projectDir: "/work/app" }))).name, "bbbb");
  await assert.rejects(attachById("env-1", "bbbb", "old-way", record({})), /Sandbox old-way does not say where its workspace is/);
});

test("once: a command asked for with `once` is started exactly once, across a stream that drops before its reply and across a second ask", async () => {
  const { runIn } = await import("../src/sandbox.ts");
  const { Connection } = await import("../src/connection.ts");
  // The far end as the daemon is: a reply is kept under its request id; a run is kept under its name.
  const replies = new Map<string, string>();
  const runs = new Map<string, { started: number; exitCode: number; output: string }>();
  const seen: string[] = [];
  let opened = 0;
  const open = async (onText: (text: string) => void) => {
    opened += 1;
    const mine = opened;
    let end!: () => void;
    const ended = new Promise<void>(resolve => (end = resolve));
    return {
      write: (line: string) => {
        const request = JSON.parse(line) as { id: string; route: string; body: { command?: string; once?: string } };
        seen.push(`${mine}:${request.id}`);
        if (!replies.has(request.id)) {
          const name = request.body.once!;
          const had = runs.get(name);
          if (!had) runs.set(name, { started: 1, exitCode: 0, output: `ran ${request.body.command}` });
          const run = runs.get(name)!;
          replies.set(request.id, `${JSON.stringify({ id: request.id, status: 200, reply: { name, exitCode: run.exitCode, output: run.output, ...(had ? { recorded: true } : {}) } })}\n`);
        }
        // The first stream dies with the command started and its reply not delivered.
        if (mine === 1) return void setImmediate(end);
        setImmediate(() => onText(replies.get(request.id)!));
      },
      ended,
      close: end,
    };
  };
  const connection = new Connection(open);
  const target = { sandboxId: "s", environmentId: "e", projectDir: "/work/app" };
  const first = await runIn(target, { command: "npm run migrate", once: "migrate-1" }, connection);
  assert.deepEqual(first, { name: "migrate-1", exitCode: 0, output: "ran npm run migrate" });
  assert.equal(opened, 2, "the request was sent again on a second stream");
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.split(":")[1], seen[1]!.split(":")[1], "sent again under the SAME id, so the daemon answers from what it kept");
  assert.equal(runs.get("migrate-1")!.started, 1);
  // Asked again (another call, another id): the same run is reported, and nothing is started.
  const again = await runIn(target, { command: "npm run migrate", once: "migrate-1" }, connection);
  assert.equal(again.recorded, true);
  assert.equal(runs.size, 1);
  connection.close();
});

test("sandbox run: the arguments the CLI hands over become the daemon's run request", async () => {
  const { parseRunArgs } = await import("../src/sandbox.ts");
  assert.deepEqual(parseRunArgs(["--once", "migrate-1", "--", "npm", "run", "migrate"]), { once: "migrate-1", command: "npm run migrate" });
  // One word after -- is a shell line, passed as it is; several words each stay one word.
  assert.deepEqual(parseRunArgs(["--", "cd apps/api && npm test"]), { command: "cd apps/api && npm test" });
  assert.deepEqual(parseRunArgs(["--", "sh", "-c", "echo 'it is' $HOME"]), { command: `sh -c 'echo '\\''it is'\\'' $HOME'` });
  assert.deepEqual(parseRunArgs(["--service", "api", "--timeout", "600", "--rerun", "--name", "bench", "node", "bench.js"]), { service: "api", timeoutSec: 600, rerun: true, name: "bench", command: "node bench.js" });
  // What follows -- is never read as an option of ours.
  assert.deepEqual(parseRunArgs(["--once", "a", "--", "grep", "--once", "x"]), { once: "a", command: "grep --once x" });
  // A name alone asks how that run stands.
  assert.deepEqual(parseRunArgs(["--once", "migrate-1"]), { once: "migrate-1" });
  assert.throws(() => parseRunArgs([]), /takes a command/);
  assert.throws(() => parseRunArgs(["--once", "--", "x"]), /--once takes a value/);
  assert.throws(() => parseRunArgs(["--timeout", "0", "--", "x"]), /1 to 3600/);
  assert.throws(() => parseRunArgs(["--onse", "a", "--", "x"]), /Unknown option "--onse"/);
});

test("sandbox run: what follows -- belongs to the command, even words that are options of the sandbox verb", () => {
  // `--target bogus` before -- is the verb's and is refused; after --, it is the command's, and the verb goes on to
  // look for a project (there is none in an empty directory). The target is raildev throughout: the default one,
  // railway, is refused before a project is looked for (its own test, below).
  const empty = temp("rlocal-run-args");
  const rlocal = (...args: string[]) => {
    const ran = spawnSync(join(REPO, "bin", "rlocal"), ["sandbox", "run", ...args], { cwd: empty, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: "", RLOCAL_SANDBOX_TARGET: "raildev" } });
    return `${ran.stdout}${ran.stderr}`;
  };
  assert.match(rlocal("--target", "bogus", "--", "npm", "test"), /Unknown sandbox target "bogus"/);
  const after = rlocal("--", "npm", "test", "--target", "bogus", "--size", "huge", "--box", "nope");
  assert.doesNotMatch(after, /Unknown sandbox target/);
  assert.match(after, /No \.railway\/railway\.ts found/);
});

test("a named save is a copy taken under the seal: sealed first, unsealed after whatever the copy did, and nothing is copied when the seal is refused", async () => {
  const { underSeal } = await import("../src/sandbox.ts");
  const channel = (answers: Record<string, { status: number; reply: Record<string, unknown> }>) => {
    const order: string[] = [];
    return { order, request: async <R>(route: string) => (order.push(route), answers[route] as { status: number; reply: R }) };
  };
  // The order, and what is reported.
  const fine = channel({ "/seal": { status: 200, reply: { ok: true } }, "/unseal": { status: 200, reply: { ok: true, changedWhileSealed: ["notes.txt"] } } });
  const done = await underSeal(fine, async () => (fine.order.push("copy"), "the checkpoint"));
  assert.deepEqual(fine.order, ["/seal", "copy", "/unseal"]);
  assert.equal(done.taken, "the checkpoint");
  assert.equal(done.unsealed, true);
  assert.deepEqual(done.changedWhileSealed, ["notes.txt"]);
  assert.ok(done.sealedMs >= done.sealMs);
  // A refused seal (a container that will not stop, a snapshot that cannot be taken): no copy, and the reason is said.
  const refused = channel({ "/seal": { status: 200, reply: { ok: false, reason: "the work in progress could not be committed (index.lock)" } } });
  await assert.rejects(underSeal(refused, async () => void refused.order.push("copy")), /could not be sealed \(the work in progress could not be committed \(index\.lock\)\); nothing was saved/);
  assert.deepEqual(refused.order, ["/seal"]);
  // The copy fails (the platform refuses the checkpoint): the workspace is not left sealed.
  const failing = channel({ "/seal": { status: 200, reply: { ok: true } }, "/unseal": { status: 200, reply: { ok: true } } });
  await assert.rejects(underSeal(failing, async () => Promise.reject(new Error("checkpoint refused"))), /checkpoint refused/);
  assert.deepEqual(failing.order, ["/seal", "/unseal"]);
  // The seal cannot be lifted: the copy was still taken, and the caller is told.
  const stuck = channel({ "/seal": { status: 200, reply: { ok: true } }, "/unseal": { status: 200, reply: { ok: false } } });
  assert.equal((await underSeal(stuck, async () => 1)).unsealed, false);
});

test("the bring-up's wait for a copy's daemon is bounded by the clock, says what it found on the disk, and asks for the session to be started again when the daemon is silent", async () => {
  const { untilOpen } = await import("../src/sandbox.ts");
  const dir = temp("rlocal-until");
  const projectDir = join(dir, "work");
  mkdirSync(join(projectDir, ".railway", "local"), { recursive: true });
  const answer = join(dir, "answer");
  const relay = join(dir, "relay");
  writeFileSync(relay, `#!/bin/sh\ncat >/dev/null\ncat ${answer} 2>/dev/null\n`);
  chmodSync(relay, 0o755);
  const wait = (bounds: { totalSec: number; silentSec: number }) => spawnSync("sh", ["-c", untilOpen("app", { ...bounds, projectDir, relay })], { encoding: "utf8" });
  // The state found live: the record names a socket path that does not exist, and the daemon's process is running.
  writeFileSync(join(projectDir, ".railway", "local", "apply-server.json"), JSON.stringify({ pid: process.pid, socket: join(dir, "gone.sock"), stamp: "x" }, null, 2));
  const began = Date.now();
  const silent = wait({ totalSec: 5, silentSec: 1 });
  assert.equal(silent.status, 48);
  assert.ok(Date.now() - began < 9000, "the wait went on past its bound");
  const asked = silent.stdout.split("\n").filter(line => line.startsWith("\u001edaemon? "));
  assert.equal(asked.length, 3, "it asks for the session three times at most");
  assert.match(asked[0]!, new RegExp(`its record names process ${process.pid}, which is running, and the socket .*gone\\.sock, which does not exist`));
  assert.match(silent.stdout, /\u001efailed the workspace's daemon did not say open in \d+ s: its record names process \d+, which is running, and the socket .*, which does not exist/);
  // A daemon that answers but never opens (preparing): no restart is asked for, and the end says the lock it last gave.
  writeFileSync(answer, `{"id":"x","status":200,"reply":{"lock":"preparing"}}\n`);
  const preparing = wait({ totalSec: 3, silentSec: 1 });
  assert.equal(preparing.status, 48);
  assert.doesNotMatch(preparing.stdout, /daemon\? /);
  assert.match(preparing.stdout, /did not say open in \d+ s: it last answered that its lock is preparing; /);
  // No record at all; then open ends the wait at once; failed ends it with the daemon's word.
  spawnSync("rm", [join(projectDir, ".railway", "local", "apply-server.json")]);
  writeFileSync(answer, "");
  assert.match(wait({ totalSec: 2, silentSec: 1 }).stdout, /daemon\? no daemon has recorded itself/);
  // A daemon that is starting (its file names a live process and what it waits for): said, and NO second session is asked for.
  writeFileSync(join(projectDir, ".railway", "local", "daemon.starting.json"), `${JSON.stringify({ pid: process.pid, at: new Date().toISOString(), waits: "asking the daemon recorded as process 201 who it is, for ten seconds at most" })}\n`);
  const starting = wait({ totalSec: 3, silentSec: 1 }).stdout;
  assert.doesNotMatch(starting, /daemon\? /);
  assert.match(starting, new RegExp(`\u001edaemon: process ${process.pid} is starting and waits: asking the daemon recorded as process 201 who it is, for ten seconds at most`));
  // The same file left by a process that is gone decides nothing.
  writeFileSync(join(projectDir, ".railway", "local", "daemon.starting.json"), `${JSON.stringify({ pid: 2147483646, at: "x", waits: "y" })}\n`);
  assert.match(wait({ totalSec: 2, silentSec: 1 }).stdout, /daemon\? no daemon has recorded itself/);
  writeFileSync(answer, `{"id":"x","status":200,"reply":{"lock":"open"}}\n`);
  assert.equal(wait({ totalSec: 5, silentSec: 1 }).status, 0);
  writeFileSync(answer, `{"id":"x","status":200,"reply":{"lock":"failed"}}\n`);
  assert.equal(wait({ totalSec: 5, silentSec: 1 }).status, 48);
});

test("resume by a sandbox's name finds a named save of it: the platform lists a save with no source, this checkout's record of the save has it", async () => {
  const { chooseResume, withSources } = await import("../src/sandbox.ts");
  // As raildev lists them (read live): a named save and an automatic template, both with no source.
  const listed = [
    { key: "before-refactor", createdAt: "2026-12-06T02:55:03.584Z", sourceSandboxId: null, sourceSandboxName: null, teardownPrepare: null, volumeMountPaths: ["/data/db"] },
    { key: "auto-app-b9b9c48436c97882", createdAt: "2026-12-06T02:46:20.494Z", sourceSandboxId: null, sourceSandboxName: null, teardownPrepare: null, volumeMountPaths: [] },
  ];
  const refs = [{ ref: "refs/remotes/rlocal-7a43e185/app-c1cd", commit: "44188fb9" }];
  // Without the record the save is not found, and the resume falls to what was exported (everything rebuilt).
  assert.equal(chooseResume("app-c1cd", [], listed, refs).how, "refs");
  const records = { "before-refactor": { from: "7a43e185-611b", fromName: "app-c1cd" }, "auto-app-b9b9c48436c97882": { from: "7a43e185-611b", fromName: "app-c1cd", automatic: true } };
  const chosen = chooseResume("app-c1cd", [], withSources(listed, records), refs);
  assert.equal(chosen.how, "capture");
  assert.deepEqual(chosen.how === "capture" && [chosen.key, chosen.from, chosen.name, chosen.kind], ["before-refactor", "7a43e185-611b", "app-c1cd", "save"]);
  // By the sandbox's id too; an automatic template is never taken for a sandbox's saved state; a row that has a source keeps it.
  assert.equal(chooseResume("7a43e185-611b", [], withSources(listed, records), []).how, "capture");
  assert.equal(withSources(listed, records)[1]!.sourceSandboxId, null);
  const own = [{ key: "teardown.x", sourceSandboxId: "x", sourceSandboxName: "n" }];
  assert.deepEqual(withSources(own, { "teardown.x": { from: "y" } }), own);
});

test("an exec that is safe to run twice is run again when the transport gave up, and its failure keeps what every try printed; a command's own failure is never run again", async () => {
  const { execAgain, transportFailed } = await import("../src/sandbox.ts");
  // What the CLI printed at 03:46Z on raildev (door A's evidence): the platform's answer was not JSON.
  const cut = { status: 1, output: "Error: could not read the sandbox\n\nCaused by:\n    0: error decoding response body\n    1: expected value at line 1 column 1\n" };
  assert.equal(transportFailed(cut), true);
  assert.equal(transportFailed({ status: 1, output: "exec stream failed\nCaused by:\n    0: tungstenite error\n    1: WebSocket protocol error: Connection reset without closing handshake" }), true);
  assert.equal(transportFailed({ status: 2, output: "bash: nope: command not found" }), false);
  assert.equal(transportFailed({ status: 0, output: "error decoding response body" }), false, "a command that succeeded and printed those words");
  let runs = 0;
  const twice = await execAgain(async () => ((runs += 1) < 3 ? cut : { status: 0, output: "prepared" }), 2, 1);
  assert.deepEqual([twice.status, twice.output, twice.tries, runs], [0, "prepared", 3, 3]);
  runs = 0;
  const never = await execAgain(async () => ((runs += 1), cut), 2, 1);
  assert.equal(never.status, 1);
  assert.equal(runs, 3);
  assert.match(never.output, /try 1: [\s\S]*expected value at line 1 column 1[\s\S]*try 3: /);
  runs = 0;
  const own = await execAgain(async () => ((runs += 1), { status: 2, output: "no such file" }), 2, 1);
  assert.deepEqual([own.status, own.output, runs], [2, "no such file", 1]);
});

test("the bring-up's exec has a bound for each step: a first exec that never answers is ended and sent again, a staging that hangs too, and a long build is only said, never ended", async () => {
  const { stepWatch } = await import("../src/sandbox.ts");
  let clock = 0;
  const watch = stepWatch(300_000, () => clock);
  // reach: 45 s + 1 s per 50 KB sent = 51 s here. Told once after 10 s, hung past the bound.
  clock = 9_000;
  assert.deepEqual(watch.check(), {});
  clock = 11_000;
  assert.match(watch.check().tell!, /waiting for the sandbox to answer its first exec \(11 s so far; it is ended and sent again after 51 s\)/);
  assert.deepEqual(watch.check(), {}, "said once");
  clock = 50_000;
  assert.equal(watch.check().hung, undefined);
  clock = 52_000;
  assert.deepEqual(watch.check().hung, { step: "reach", seconds: 52, what: "the sandbox did not answer the exec that carries rlocal and the workspace" });
  // The S6 case: 19 minutes with nothing. Without a bound it waited; with one it is hung at 52 s.
  // stage: bounded at 180 s from the first line.
  const second = stepWatch(0, () => clock);
  second.reached();
  clock += 30_000;
  assert.match(second.check().tell!, /put rlocal and the workspace in place \(30 s so far/);
  // Still saying things for ten minutes: never ended, whatever the total.
  for (let minute = 0; minute < 10; minute += 1) {
    clock += 60_000;
    second.output();
    assert.equal(second.check().hung, undefined);
  }
  // Then nothing for 181 s: ended.
  clock += 181_000;
  assert.deepEqual([second.check().hung?.step, second.check().hung?.seconds], ["stage", 181]);
  // up: never hung from here; a silence of a minute is said, once a minute, and output resets it.
  const third = stepWatch(0, () => clock);
  third.reached();
  third.staged();
  clock += 20 * 60_000;
  const quiet = third.check();
  assert.equal(quiet.hung, undefined);
  assert.match(quiet.tell!, /nothing from rlocal up in the sandbox for 1200 s/);
  assert.equal(quiet.ask, true, "a silence is said together with an ask beside the stream");
  assert.deepEqual(third.check(), {});
  third.output();
  clock += 30_000;
  assert.deepEqual(third.check(), {});
  assert.equal(third.step, "up");
});

test("a silent rlocal up is ended only when the sandbox has answered nothing beside the stream for five minutes; a line or an answer starts that over", async () => {
  const { stepWatch } = await import("../src/sandbox.ts");
  let clock = 0;
  const watch = stepWatch(0, () => clock);
  watch.reached();
  watch.staged();
  const minute = (answer: boolean | undefined) => {
    clock += 61_000;
    const seen = watch.check();
    if (seen.ask && answer !== undefined) watch.answered(answer);
    return seen;
  };
  // Silent for an hour, but the sandbox answers each ask: never ended (a long build that prints nothing).
  for (let n = 0; n < 60; n += 1) assert.equal(minute(true).hung, undefined);
  // No answer: not ended at once...
  for (let n = 0; n < 4; n += 1) assert.equal(minute(false).hung, undefined, `minute ${n}`);
  // ...one answer in between starts the five minutes over...
  assert.equal(minute(true).hung, undefined);
  for (let n = 0; n < 4; n += 1) assert.equal(minute(false).hung, undefined);
  // ...and so does a line of the stream.
  watch.output();
  for (let n = 0; n < 5; n += 1) assert.equal(minute(false).hung, undefined);
  // Five minutes past the first unanswered ask, with nothing printed: ended, as `up`.
  const ended = minute(false);
  assert.equal(ended.hung?.step, "up");
  assert.match(ended.hung!.what, /stopped answering while rlocal up ran/);
});

test("the host's share of a step's CPU time is the steal between two cpu lines", async () => {
  const { stealOver } = await import("../src/sandbox.ts");
  assert.equal(stealOver({ all: 1000, steal: 40 }, { all: 7029, steal: 1496 }), 24.1);
  assert.equal(stealOver({ all: 1000, steal: 40 }, { all: 1000, steal: 40 }), undefined, "no time passed");
  assert.equal(stealOver(undefined, { all: 1, steal: 0 }), undefined);
  assert.equal(stealOver({ all: 1000, steal: 40 }, { all: 900, steal: 10 }), undefined, "another boot's counters");
});

test("a stall's facts are said in one line, and name out of memory when the kernel killed for it or almost nothing is available", async () => {
  const { stallFacts } = await import("../src/sandbox.ts");
  const fine = stallFacts("MemTotal: 2200 MB\nMemAvailable: 900 MB\nSwapTotal: 0 MB\nSwapFree: 0 MB\nload 1.20 0.80 0.50\ncpu 24 57 \ncontainer launchpad-api-1 running\ncontainer launchpad-db-1 running\ncontainer launchpad-migrate-1 exited\n");
  assert.equal(fine.outOfMemory, false);
  assert.equal(fine.line, "memory 900 MB available of 2200 MB; no swap; load 1.20 0.80 0.50; 24% of the CPU taken by the host since boot (steal), tasks waiting for a CPU 57% of the last ten seconds; no out-of-memory kill in the kernel's log; containers: 2 running, 1 exited (launchpad-migrate-1)");
  const killed = stallFacts("MemTotal: 2200 MB\nMemAvailable: 700 MB\nload 9.1 8.0 4.0\noom: [ 1234.5] Out of memory: Killed process 4321 (node) total-vm:3000000kB\n");
  assert.equal(killed.outOfMemory, true);
  assert.match(killed.line, /out-of-memory kills: Out of memory: Killed process 4321 \(node\)/);
  assert.match(killed.line, /Docker did not answer in 3 s/);
  assert.equal(stallFacts("MemTotal: 2200 MB\nMemAvailable: 40 MB\n").outOfMemory, true);
});

test("a sandbox brought up again whose workspace was left sealed is unsealed, not handed to rlocal up; a seal held by a fork in flight is left alone", async () => {
  const { sealLeft } = await import("../src/sandbox.ts");
  assert.equal(sealLeft("open", []), "open");
  assert.equal(sealLeft(undefined, []), "open", "no daemon answered: the bring-up starts one");
  assert.equal(sealLeft("sealed", []), "lift");
  assert.equal(sealLeft("sealed", ["a", "b"]), "busy");
  assert.equal(sealLeft("sealing", []), "busy", "a seal still being taken is somebody's, now");
  assert.equal(sealLeft("preparing", []), "open");
});

test("resume from the repository: a name is the sandbox's that owned it, not a fork's copy of its branch; candidates that cannot be told apart are listed, never 'nothing'", async () => {
  const { chooseResume, severalSaid, exportedNames } = await import("../src/sandbox.ts");
  const sha = (n: number) => String(n).repeat(40);
  // Found live: the base and its two forks each exported the base's branch.
  const refs = [
    { ref: "refs/remotes/origin/main", commit: sha(9) },
    { ref: "refs/remotes/rlocal-6ab1a391/launchpad-2c94", commit: sha(1) },
    { ref: "refs/rlocal/6ab1a391/seed", commit: sha(0) },
    { ref: "refs/rlocal/6ab1a391/wip/launchpad-2c94", commit: sha(2) },
    { ref: "refs/remotes/rlocal-d9176977/launchpad-2c94", commit: sha(1) },
    { ref: "refs/remotes/rlocal-d9176977/launchpad-2c94-sweep-1", commit: sha(3) },
    { ref: "refs/rlocal/d9176977/wip/launchpad-2c94-sweep-1", commit: sha(4) },
    { ref: "refs/remotes/rlocal-aaaa1111/launchpad-2c94", commit: sha(1) },
    { ref: "refs/remotes/rlocal-aaaa1111/launchpad-2c94-sweep-2", commit: sha(5) },
  ];
  assert.deepEqual(chooseResume("launchpad-2c94", [], [], refs), { how: "refs", id8: "6ab1a391", branch: "launchpad-2c94", commit: sha(1), wip: sha(2) }, "the seeded sandbox owns the name; its uncommitted work comes with it");
  assert.deepEqual(chooseResume("launchpad-2c94-sweep-1", [], [], refs), { how: "refs", id8: "d9176977", branch: "launchpad-2c94-sweep-1", commit: sha(3), wip: sha(4) }, "a fork by its own name");
  // No seed ref (a base started from a save): the only one that holds no other branch.
  const unseeded = refs.filter(entry => !entry.ref.endsWith("/seed"));
  assert.equal((chooseResume("launchpad-2c94", [], [], unseeded) as { id8: string }).id8, "6ab1a391");
  // Nothing tells them apart: listed, with what each is.
  const two = unseeded.filter(entry => !entry.ref.includes("6ab1a391"));
  const several = chooseResume("launchpad-2c94", [], [], two);
  assert.equal(several.how, "several");
  const said = severalSaid("launchpad-2c94", several as never);
  assert.match(said, /d9176977 {2}launchpad-2c94 at 11111111.*also holds launchpad-2c94-sweep-1/);
  assert.match(said, /aaaa1111/);
  assert.doesNotMatch(said, /no branch/);
  // By id: a fork holds two branches; they are listed. A base holds one.
  assert.equal(chooseResume("d9176977-0000-0000-0000-000000000000", [], [], refs).how, "several");
  assert.equal((chooseResume("6ab1a391", [], [], refs) as { branch: string }).branch, "launchpad-2c94");
  assert.equal(chooseResume("never-was", [], [], refs).how, "nothing");
  assert.deepEqual(exportedNames(refs), ["launchpad-2c94", "launchpad-2c94-sweep-1", "launchpad-2c94-sweep-2"]);
});

test("save-vouched 2, 3: the manifest names the trees it vouches for, by kind; it is written after a whole-disk sync, closed, and synced itself", async () => {
  const { wholeWriteShell, vouchedFor, notVouched, WHOLE_FILE, DOCKER_VOLUMES } = await import("../src/sandbox.ts");
  assert.equal(WHOLE_FILE, "/work/.rlocal/template-whole");
  // rlocal's tree and the home's host state always; the workspace and the data only where the save IS that work.
  const home = ["/root/.profile", "/root/.bash_profile", "/root/.bash_login", "/work/.rlocal/handover.md"];
  assert.deepEqual(vouchedFor("app", "automatic", ["/data/db"]), { trees: ["/opt/rlocal", ...home], stores: [] });
  assert.deepEqual(vouchedFor("app", "named", ["/data/db", DOCKER_VOLUMES]), { trees: ["/opt/rlocal", ...home, "/work/app"], stores: ["/data/db", "/var/lib/docker/volumes"] });
  assert.deepEqual(vouchedFor("app", "capture").trees, ["/opt/rlocal", ...home, "/work/app"]);
  assert.match(notVouched("automatic"), /workspace is seeded again.*stores are emptied/);
  const write = wholeWriteShell("11111111-2222", "named", vouchedFor("app", "named", ["/data/db"])).split("\n");
  const at = (pattern: RegExp) => write.findIndex(line => pattern.test(line));
  assert.equal(write.filter(line => line === "sync").length, 2);
  assert.ok(at(/^while :; do touch "\$M\.mark"/) < at(/^sync$/), "stillness first");
  assert.ok(at(/^sync$/) < at(/^\{ echo "save 11111111-2222 named"$/), "the manifest after the sync, naming the sandbox and the kind");
  assert.ok(at(/^echo "end /) < write.lastIndexOf("sync"), "and synced itself");
  assert.match(write[at(/^echo "end /)]!, /mv "\$M\.tmp" "\$M"/, "under its name only once closed");
  const body = write.join("\n");
  assert.match(body, /for t in \/opt\/rlocal \/root\/\.profile .* \/work\/app; do wf "\$t" -printf '%s %T@ %p\\n' > "\$M\.w"; echo "tree \$\(wc -l < "\$M\.w" \| tr -d ' '\) \$t"/, "each vouched tree is named with its count, from the one walk that also lists its files");
  assert.match(body, /\n  wimgline\n/, "Docker's images by id, from one call that also says whether Docker answers");
  assert.match(body, /wimgline\(\) \{ i=\$\(docker images -q --no-trunc 2>\/dev\/null\) \|\| return 1;/);
  // The 200 newest files are hashed by one process, not one a file; each step says what it cost.
  assert.match(body, /sort -rn \| head -200 \| cut -d' ' -f2- \| whash; rm -f "\$M\.walk"/);
  assert.match(body, /whash\(\) \{ tr '\\n' '\\0' \| xargs -0 -r sha256sum 2>\/dev\/null \| sed /);
  assert.doesNotMatch(body, /while IFS= read -r p; do echo "hash \$\(sha256sum/);
  for (const name of ["sync", "walk", "images", "hash", "sync2", "whole"]) assert.ok(body.includes(`echo "${name}_ms=$(wms `), `${name}_ms is printed`);
  assert.match(body, /for s in \/data\/db; do echo "store \$s"/);
  assert.match(body, /! -path '\*\/\.railway\/local\/\*'/, "rlocal's own state is nobody's work");
});

test("save-vouched 1, 2: stillness is a newer-than test against a mark (one large file being written is seen), and the after-check is by time, on the source", async () => {
  const { wholeWriteShell, wholeAfterShell, vouchedFor } = await import("../src/sandbox.ts");
  const write = wholeWriteShell("id", "automatic", vouchedFor("app", "automatic"));
  // The wait: touch a mark, a second, nothing newer by content (-newer) or by inode (-cnewer) in any vouched tree.
  assert.match(write, /touch "\$M\.mark"; sleep 1; moved=\$\(for t in \/opt\/rlocal \/root\/\.profile [^;]*; do wnew "\$t" "\$M\.mark"; done/);
  assert.doesNotMatch(write, /pgrep|wc -l\); \[ "\$now" = "\$was" \]/, "not a count that stands still, not a process name");
  assert.match(write, /-ge 120 \] && \{ rm -f "\$M\.mark"; echo "whole=moving \$moved"; exit 47; \}/);
  assert.match(write, /mv "\$M\.mark" "\$M\.at"/, "the last mark is the moment the disk was still");
  assert.ok(write.indexOf('mv "$M.mark" "$M.at"') < write.indexOf("\nsync\n"), "taken before the sync: everything after it is after the save");
  const after = wholeAfterShell("app", vouchedFor("app", "automatic"));
  assert.match(after, /wnew\(\) \{ wf "\$1" \\\( -newer "\$2" -o -cnewer "\$2" \\\) -print -quit; \}/, "one pass, by content or by inode, stopped at the first");
  assert.match(after, /new=\$\(wnew "\$t" "\$M\.at"\)/);
  assert.match(after, /\[ "\$now" = "\$n" \] \|\| \{ echo "\$t held \$n files at the save and holds \$now"; exit 1; \}/, "and the count equal");
  assert.match(after, /was written after the disk was synced for the save/);
  assert.match(after, /whole=ok/);
  assert.match(after, /exit 48/);
  assert.doesNotMatch(after, /docker ps/, "no store, no container rule");
});

test("save-vouched 4: a save with data is taken only under a seal; the after-check asserts no workload container ran and nothing under a store is newer", async () => {
  const { savedStores, wholeAfterShell, vouchedFor, DOCKER_VOLUMES } = await import("../src/sandbox.ts");
  assert.deepEqual(savedStores({ automatic: true, sealed: false, mounts: ["/data/db"] }), { stores: [] }, "an automatic template carries no data");
  assert.match(savedStores({ automatic: false, sealed: false, mounts: ["/data/db"] }).refuse ?? "", /needs the workspace daemon's seal/);
  assert.deepEqual(savedStores({ automatic: false, sealed: true, mounts: ["/data/db"] }), { stores: ["/data/db", DOCKER_VOLUMES] });
  assert.deepEqual(savedStores({ automatic: false, sealed: false, mounts: [] }), { stores: [] });
  const after = wholeAfterShell("app", vouchedFor("app", "named", ["/data/db", DOCKER_VOLUMES]));
  assert.match(after, /docker ps --filter status=running --filter label=com\.docker\.compose\.project=app .*grep -v -- '-railway-router-'/);
  assert.match(after, /why="the container \$ran was running while a disk with data was taken"/);
  assert.match(after, /find "\$s" \\\( -newer "\$M\.at" -o -cnewer "\$M\.at" \\\) -print -quit/);
  assert.ok(after.indexOf("docker ps") < after.indexOf("for s in closed trees hashes stores images"));
  assert.match(after, /\[ -n "\$why" \] \|\| for s in closed trees hashes stores images; do T=\$\(wt\); if why=\$\(whole_\$s\); then/, "a container that ran is the answer; the trees are not asked after it");
  assert.match(after, /whole\(\) \{ whole_closed && whole_trees && whole_hashes && whole_stores; \}/, "the steps the after-check times are those of the one test, in its order, and then the images");
});

test("save-vouched 5, 6: a start checks first; an automatic template or a named save that fails refuses; a capture without a good manifest is a crash image, said, with the workspace kept only if git finds it whole", async () => {
  const { wholeCheckShell, wholeImagesShell, captureCheckShell, teardownWholeShell, diskNotWhole } = await import("../src/sandbox.ts");
  const strict = wholeCheckShell();
  assert.match(strict, /it holds no manifest of a save/);
  assert.match(strict, /stale disk \$why/);
  assert.match(strict, /exit 45/);
  assert.doesNotMatch(strict, /whole_copy\(\) \{ :; \}/);
  assert.match(strict, /why=\$\(whole_copy\)/, "a start asks the copy's own question, never the source's");
  assert.match(wholeCheckShell(true), /\[ -e "\$M" \] \|\| whole_copy\(\) \{ :; \}/, "a named save from before there was a manifest is let through");
  assert.match(wholeImagesShell(), /whole_images\) \|\| \{.*stale disk \$why.*exit 45/);
  assert.equal(diskNotWhole("stale disk /opt/rlocal held 3700 files at the save and holds 3699"), "/opt/rlocal held 3700 files at the save and holds 3699");
  assert.equal(diskNotWhole("stale template"), undefined);
  assert.equal(diskNotWhole(undefined), undefined);
  const capture = captureCheckShell("app", "box-1");
  assert.match(capture, /if \{ \[ -z "\$prep" \] \|\| \{ why="\$prep"; false; \}; \} && why=\$\(whole_closed\) && \{ \[ "\$\(head -n 1 "\$M"\)" = 'save box-1 capture' \] \|\| .* && why=\$\(whole_copy\); then/);
  assert.match(capture, /disk whole trees=/);
  assert.match(capture, /disk crash-image \$why.*; rm -rf \/opt\/rlocal\/\.rlocal-sync \/opt\/rlocal\/node_modules; fsck=1; fi/);
  assert.match(capture, /\[ "\$fsck" = 0 \] \|\| git -C \/work\/app fsck --connectivity-only .*stale workspace.*exit 46/);
  assert.doesNotMatch(capture, /stale disk/, "a capture is never refused for its manifest");
  // The teardown step's own: the same manifest, of kind capture, within the step's 30 s.
  const prepare = teardownWholeShell("app", "abc", ["/data/db"]);
  assert.match(prepare, /echo "save abc capture"/);
  assert.match(prepare, /-ge 10 \]/);
  assert.match(prepare, /\/work\/app/);
});

test("ready-says-data: what a new sandbox's data is, by how it began; said in /ready and left on the disk for the daemon", async () => {
  const { dataAtStart, dataSaid, startDataShell } = await import("../src/sandbox.ts");
  assert.equal(dataAtStart({ path: "fork" }), "copy");
  assert.equal(dataAtStart({ path: "template" }), "copy");
  assert.equal(dataAtStart({ path: "capture", withData: true }), "copy");
  assert.equal(dataAtStart({ path: "capture", withData: false }), "fresh");
  // An automatic template: its stores are emptied and its volumes forked anew, so what ran once on the source's data has not run here.
  assert.equal(dataAtStart({ path: "automatic-template" }), "fresh");
  // The case the disk cannot tell: the template's own data was asked for.
  assert.equal(dataAtStart({ path: "automatic-template", templateData: true }), "copy");
  assert.equal(dataSaid({ data: "fresh" }), "fresh");
  assert.equal(dataSaid({ freshData: true }), "fresh");
  assert.equal(dataSaid({}), "copy");
  const shell = startDataShell("app", "11111111-2222", "fresh");
  assert.match(shell, /D=\/work\/app\/\.railway\/local\/workspace/);
  assert.match(shell, /'\{"sandbox":"11111111-2222","data":"fresh"\}' > "\$D\/start-data\.json\.tmp" && mv "\$D\/start-data\.json\.tmp" "\$D\/start-data\.json"/);
});

test("the same-slice template fallback is on by default; RLOCAL_NEAREST_TEMPLATE=off is the way out", async () => {
  const { nearestWanted } = await import("../src/sandbox.ts");
  assert.equal(nearestWanted({}), true);
  assert.equal(nearestWanted({ RLOCAL_NEAREST_TEMPLATE: "1" }), true);
  assert.equal(nearestWanted({ RLOCAL_NEAREST_TEMPLATE: "off" }), false);
});

test("a fork owes what a save owes: the base's manifest under the seal vouches for the workspace and the data, and the fork's first exec checks its own disk and says what the check cost", async () => {
  const { vouchedFor, wholeWriteShell, wholeCheckShell, savedStores, DOCKER_VOLUMES } = await import("../src/sandbox.ts");
  const vouched = vouchedFor("app", "fork", savedStores({ automatic: false, sealed: true, mounts: ["/data/db"] }).stores);
  assert.deepEqual(vouched, { trees: ["/opt/rlocal", "/root/.profile", "/root/.bash_profile", "/root/.bash_login", "/work/.rlocal/handover.md", "/work/app"], stores: ["/data/db", DOCKER_VOLUMES] });
  assert.match(wholeWriteShell("base-id", "fork", vouched), /echo "save base-id fork"/);
  assert.match(wholeCheckShell(), /disk-checked \$\(\( \(\$\(date \+%s%N\) - C0\) \/ 1000000 \)\)/);
});

test("a home's host state: the profile files and the handover note are vouched by 'not newer'; the host's live state is out of every stillness test and named as checked at start", async () => {
  const { wholeWriteShell, wholeCheckShell, wholeAfterShell, vouchedFor, HOME_LIVE, HOME_FILES } = await import("../src/sandbox.ts");
  assert.deepEqual(HOME_FILES, ["/root/.profile", "/root/.bash_profile", "/root/.bash_login", "/work/.rlocal/handover.md"]);
  assert.deepEqual(HOME_LIVE, ["/root/.t3", "/root/.claude", "/root/.claude.json", "/root/.cache"]);
  const vouched = vouchedFor("app", "named");
  // The home directory itself is no tree: only what something of ours writes there.
  assert.ok(!vouched.trees.includes("/root"));
  const write = wholeWriteShell("home-id", "named", vouched);
  const tested = [write, wholeAfterShell("app", vouched), wholeCheckShell()].join("\n").split("\n").filter(line => /wnew|wf "/.test(line) && !/^(wf|wnew)\(\)/.test(line)).join("\n");
  for (const path of HOME_LIVE) {
    assert.ok(write.includes(`echo "checked-at-start ${path}"`), `${path} is named in the manifest`);
    assert.ok(!new RegExp(`(^| )${path.replace(/[.\/]/g, "\\$&")}( |;|$)`, "m").test(tested), `${path} is in no test of stillness`);
  }
  assert.match(write, /for t in \/opt\/rlocal \/root\/\.profile \/root\/\.bash_profile \/root\/\.bash_login \/work\/\.rlocal\/handover\.md \/work\/app; do wnew "\$t" "\$M\.mark"/);
});

test("an automatic save asks the daemon to hold builds and applies for the capture's window: held, busy (put off), or a daemon without the route (no hold)", async () => {
  const { holdSaid } = await import("../src/sandbox.ts");
  assert.deepEqual(holdSaid({ status: 200, reply: { held: true, generation: 7 } }), { how: "held", generation: 7 });
  assert.deepEqual(holdSaid({ status: 409, reply: { held: false, waitingFor: ["build of api"] } }), { how: "busy", waitingFor: ["build of api"] });
  assert.deepEqual(holdSaid({ status: 200, reply: { held: false } }), { how: "busy", waitingFor: [] });
  // A daemon that has no such route, or no answer at all: the save goes on; the after-check and the retry are the guard.
  assert.deepEqual(holdSaid({ status: 404, reply: {} }), { how: "none" });
  assert.deepEqual(holdSaid({ status: 200, reply: { where: {} } as never }), { how: "none" });
  assert.deepEqual(holdSaid({ status: 503, reply: null }), { how: "none" });
  assert.deepEqual(holdSaid(undefined), { how: "none" });
});

test("a sandbox command closes its held connections when its work throws, so the process can end with its answer", async () => {
  const { closingAfter } = await import("../src/sandbox.ts");
  let closed = 0;
  await assert.rejects(closingAfter(async () => { throw new Error("Nothing was saved"); }, () => void (closed += 1)), /Nothing was saved/);
  assert.equal(closed, 1, "closed after a throw");
  assert.equal(await closingAfter(async () => 0, () => void (closed += 1)), 0);
  assert.equal(closed, 2, "and after an answer");
  // The save itself goes through it (up, fork and destroy close in their own finally).
  const source = (await import("node:fs")).readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.match(source, /export async function sandboxSave\([^)]*\): Promise<number> \{[^}]*return closingAfter\(\(\) => sandboxSaveHeld\(/s);
  for (const name of ["sandboxUp", "sandboxFork", "sandboxDestroy"]) assert.match(source.slice(source.indexOf(`export async function ${name}(`), source.indexOf(`export async function ${name}(`) + 600), /finally \{\s*disconnectAll\(\);/, name);
});

test("what can be known before a seal is checked before it: the trees a seal does not quiet are still, or nothing is stopped", async () => {
  const { wholePrecheckShell, vouchedFor } = await import("../src/sandbox.ts");
  const pre = wholePrecheckShell(vouchedFor("app", "automatic").trees);
  assert.match(pre, /touch "\$M\.pre"; sleep 1; moved=\$\(for t in \/opt\/rlocal \/root\/\.profile [^;]*; do wnew "\$t" "\$M\.pre"; done/);
  assert.doesNotMatch(pre, /\/work\/app/, "the workspace is the seal's to quiet");
  assert.match(pre, /-ge 10 \] && \{ rm -f "\$M\.pre"; echo "whole=moving \$moved"; exit 47; \}/);
  assert.doesNotMatch(pre, /\nsync/, "it writes nothing and syncs nothing");
  const source = (await import("node:fs")).readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.ok(source.indexOf("wholePrecheckShell(vouchedFor(loaded.plan.slug") < source.indexOf("await underSeal(connectionTo(targetOf(box, loaded.plan.slug)), takeCopy,"), "asked before the seal");
});

test("a copy has booted before anything of ours runs in it: its check judges nothing by what is newer than the save (Docker's volume directory rewritten at boot, a volume mounted over a store, the copy's own writes), and still refuses names without their contents", async () => {
  const { wholeCheckShell, wholeAfterShell, vouchedFor, notWholeSaid, WHOLE_FILE } = await import("../src/sandbox.ts");
  const { createHash } = await import("node:crypto");
  const root = mkdtempSync(join(tmpdir(), "rlocal-copy-check-"));
  const [manifest, volumes, tool] = [join(root, "template-whole"), join(root, "volumes"), join(root, "tool")];
  mkdirSync(join(volumes, "v1", "_data"), { recursive: true });
  mkdirSync(tool);
  const files = ["a", "b", "c"].map(name => join(tool, name));
  for (const file of files) writeFileSync(file, `contents of ${file}\n`);
  writeFileSync(join(volumes, "metadata.db"), "as saved");
  const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
  const body = [`save box-1 named`, `tree 3 ${tool}`, `store ${volumes}`, ...files.map(file => `hash ${sha(readFileSync(file))} ${file}`)].map(line => `${line}\n`).join("");
  writeFileSync(manifest, `${body}end ${sha(body)}\n`);
  // The copy's question alone, on this machine's sh: GNU `head -n -1` stood in for, the timing line left out.
  const shell = wholeCheckShell().split("\n").filter(line => !line.startsWith("C0=")).join("\n").replaceAll(WHOLE_FILE, manifest);
  const ask = () => spawnSync("sh", ["-c", `head() { if [ "$2" = "-1" ]; then sed '$d' "$3"; else command head "$@"; fi; }\n${shell}\nwhy=$(whole_copy) && echo whole || { echo "$why"; exit 45; }`], { encoding: "utf8" });
  const stamp = (path: string, at: string) => assert.equal(spawnSync("touch", ["-t", at, path]).status, 0);
  // The save's mark is of the past; everything saved is older than it.
  for (const path of [...files, tool, volumes, join(volumes, "metadata.db")]) stamp(path, "202001010000");
  writeFileSync(`${manifest}.at`, "");
  stamp(`${manifest}.at`, "202001020000");
  // (ctime cannot be set back here, so the mark is moved up to now for the files; what follows is written after it.)
  spawnSync("touch", [`${manifest}.at`]);
  spawnSync("sleep", ["1.1"]);
  assert.equal(ask().stdout.trim(), "whole", ask().stderr);
  // Boot: Docker rewrites its volume directory, a volume is mounted, a container's files appear.
  writeFileSync(join(volumes, "metadata.db"), "rewritten at boot");
  mkdirSync(join(volumes, "v2"));
  assert.equal(ask().stdout.trim(), "whole", "a store is not judged on a copy");
  // The copy's own writes since: a rewrite, a removal.
  writeFileSync(files[0]!, "rewritten by the copy\n");
  spawnSync("rm", [files[1]!]);
  assert.equal(ask().stdout.trim(), "whole", "what the copy wrote since the save is its own");
  // Names without their contents: a hashed file that is not what was saved and that nothing wrote since.
  // (The mark is moved up past these writes, standing in for a disk where they are older than the save.)
  for (const file of files.slice(0, 2)) writeFileSync(file, `contents of ${file}\n`);
  writeFileSync(files[2]!, "");
  spawnSync("sleep", ["1.1"]);
  spawnSync("touch", [`${manifest}.at`]);
  const refused = ask();
  assert.equal(refused.status, 45);
  assert.match(refused.stdout, /tool\/c is not what was saved, and nothing wrote it since the save/);
  // The source's after-check keeps the strict test, stores included.
  const after = wholeAfterShell("app", vouchedFor("app", "named", ["/data/db"]));
  assert.match(after, /for s in closed trees hashes stores images; do T=\$\(wt\); if why=\$\(whole_\$s\)/);
  assert.doesNotMatch(wholeCheckShell().split("\n").filter(line => line.startsWith("C0=")).join(""), /\$\(whole\)/);
  // A named save that is refused leaves no sandbox behind, and keeps the save.
  const said = notWholeSaid("mine", "x is not what was saved", "box-9", true);
  assert.match(said, /sandbox box-9 was destroyed/);
  assert.match(said, /The template itself is kept/);
  assert.match(notWholeSaid("mine", "x", "box-9", false), /could not be destroyed: run `rlocal sandbox destroy`/);
});

test("a save has its name only once it has been checked: it is taken under an unchecked name, renamed after the after-check, never listed or started under the unchecked one, and leftovers are deleted by rule", async () => {
  const { uncheckedName, isUnchecked, leftoverUnchecked, templateName } = await import("../src/raildev.ts");
  const { uncheckedSaid } = await import("../src/sandbox.ts");
  const now = Date.parse("2026-12-06T10:00:00Z");
  const name = uncheckedName("9bff7c83-aaaa-bbbb-cccc-000000000000", now);
  assert.match(name, /^unchecked\.9bff7c83\.[0-9a-z]+$/);
  assert.equal(templateName(name), name, "the platform's rule for a name takes it");
  assert.ok(isUnchecked(name) && !isUnchecked("pinned-posts") && !isUnchecked("auto-app-1234abcd-5678ef01") && !isUnchecked("teardown.9bff7c83"));
  const listed = [
    { key: name, createdAt: "2026-12-06T09:59:00Z" },
    { key: "unchecked.ef0b088b.abc", createdAt: "2026-12-06T09:58:00Z" },
    { key: "unchecked.11111111.old", createdAt: "2026-12-06T08:30:00Z" },
    { key: "pinned-posts", createdAt: "2026-12-01T00:00:00Z" },
  ];
  // This sandbox's own earlier one, and one older than an hour; never a young one of another sandbox (a save in flight), never a named save.
  assert.deepEqual(leftoverUnchecked(listed, "9bff7c83-aaaa-bbbb-cccc-000000000000", now), [name, "unchecked.11111111.old"]);
  assert.deepEqual(leftoverUnchecked(listed, undefined, now), ["unchecked.11111111.old"]);
  assert.match(uncheckedSaid(name), /was taken but never checked/);
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  const take = source.slice(source.indexOf("const takeHeld = async"), source.indexOf("if (sealedSave) {\n    // What can be known"));
  // Order, in the one place a save is taken: under the unchecked name, the after-check, and only then the name.
  const order = ["const pending = uncheckedName(box.id);", "saveTemplate(saved.environment, box.id, pending", "wholeAfterShell(loaded.plan.slug, vouched, manifestFile(\"save\", saveToken(name)))", "deleteTemplate(saved.environment!, taken.name)", "await giveName(taken.name);"].map(text => take.indexOf(text));
  assert.match(source, /const giveName = async \(from: string\): Promise<void> => \{\n    const naming = performance\.now\(\);\n    const named = await nameChecked\(/, "the name is given by nameChecked, in one place");
  assert.ok(order.every(at => at > 0) && order.every((at, index) => index === 0 || at > order[index - 1]!), String(order));
  assert.doesNotMatch(take, /saveTemplate\(saved\.environment, box\.id, name/, "nothing is ever taken under the name itself");
  const raildev = readFileSync(new URL("../src/raildev.ts", import.meta.url), "utf8");
  assert.equal(raildev.match(/!isUnchecked\(row\.key\)/g)?.length, 2, "neither the templates nor the captures list one");
});

test("the wait for a copy's Docker engine starts no process until the engine's socket is there, and then asks once a second", async () => {
  const { DOCKER_WAIT } = await import("../src/sandbox.ts");
  assert.doesNotMatch(DOCKER_WAIT, /docker info/);
  assert.match(DOCKER_WAIT, /^for i in \$\(seq 1 240\); do \[ -S \/var\/run\/docker\.sock \] && break; sleep 0\.25; done; for i in \$\(seq 1 60\); do docker version .* && break; sleep 1; done$/);
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /docker info >\/dev\/null 2>&1 && break; sleep 0\.25/, "no loop asks the engine four times a second");
});

test("a take says so at the moment the platform is asked for the disk, and when it has answered, in the words the tools read", async () => {
  const { askingSaid, answeredSaid } = await import("../src/sandbox.ts");
  const { SAVE_ASKED } = await import("../mcp/remote.ts");
  const asking = askingSaid("save", "9bff7c83-aaaa", "unchecked.9bff7c83.abc");
  assert.equal(asking, "  asking the platform to save the disk of sandbox 9bff7c83-aaaa as unchecked.9bff7c83.abc");
  assert.match(asking, SAVE_ASKED);
  assert.match(askingSaid("copy", "9bff7c83-aaaa", "fork a"), SAVE_ASKED);
  const answered = answeredSaid("save", "held as unchecked.9bff7c83.abc until it is checked");
  assert.match(answered, /^  the platform has answered: the disk is saved; /);
  assert.doesNotMatch(answered, SAVE_ASKED, "the answer is not read as a request");
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.ok(source.indexOf("out(c.dim(askingSaid(\"save\", box.id, pending)))") < source.indexOf("await saveTemplate(saved.environment, box.id, pending"), "printed before the platform is asked");
  assert.ok(source.indexOf("askingSaid(\"copy\", from") < source.indexOf("created = await createSandbox(request)"));
});

test("a named save's seal passes how long it will wait and says what it waits for after three seconds", async () => {
  const { underSeal, sealingSaid, SEAL_WAIT_S } = await import("../src/sandbox.ts");
  assert.equal(sealingSaid(undefined), undefined);
  assert.equal(sealingSaid({}), undefined);
  assert.equal(sealingSaid({ waitingFor: "the build of generation 4", forMs: 6200 }), "  sealing: waiting for the build of generation 4 (6 s so far)");
  const asked: Array<{ route: string; body: Record<string, unknown> }> = [];
  const said: string[] = [];
  const channel = {
    async request<R>(route: string, body: Record<string, unknown>): Promise<{ status: number; reply: R }> {
      asked.push({ route, body });
      if (route === "/seal") await new Promise(resolve => setTimeout(resolve, 3800));
      if (route === "/state") return { status: 200, reply: { lock: "sealing", sealing: { waitingFor: "the build of generation 4", forMs: 3100 } } as R };
      return { status: 200, reply: { ok: true, steps: [] } as R };
    },
  };
  const done = await underSeal(channel, async () => "taken", { waitSec: SEAL_WAIT_S, said: line => said.push(line) });
  assert.equal(done.taken, "taken");
  assert.deepEqual(asked.find(entry => entry.route === "/seal")?.body, { waitSec: 300 });
  assert.deepEqual(said, ["  sealing: waiting for the build of generation 4 (3 s so far)"]);
  assert.deepEqual(asked.map(entry => entry.route), ["/seal", "/state", "/unseal"]);
});

test("a copy that fails its after-check is never named: it is deleted under its unchecked name, then taken again, given up or refused by rule; one that died before its check is a leftover, deleted at the next save of its sandbox", async () => {
  const { afterTake, diskCheckedSaid, madeReadySaid } = await import("../src/sandbox.ts");
  const { leftoverUnchecked, uncheckedName } = await import("../src/raildev.ts");
  assert.deepEqual(afterTake({ moved: undefined, automatic: true, round: 1, rounds: 4 }), { keep: true });
  assert.deepEqual(afterTake({ moved: undefined, automatic: false, round: 1, rounds: 4 }), { keep: true });
  assert.deepEqual(afterTake({ moved: "Docker's images are not the ones that were saved", automatic: true, round: 1, rounds: 4 }), { keep: false, then: "again" });
  assert.deepEqual(afterTake({ moved: "x", automatic: true, round: 3, rounds: 4 }), { keep: false, then: "again" });
  assert.deepEqual(afterTake({ moved: "x", automatic: true, round: 4, rounds: 4 }), { keep: false, then: "give-up" }, "an automatic save is not taken for ever");
  assert.deepEqual(afterTake({ moved: "x", automatic: false, round: 1, rounds: 4 }), { keep: false, then: "refuse" }, "a save a person asked for is never taken again behind their back");
  // In the one place a save is taken: a copy not kept is deleted by its unchecked name and every way out of that branch comes before the rename.
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  const take = source.slice(source.indexOf("const takeHeld = async"), source.indexOf("if (sealedSave) {\n    // What can be known"));
  const [branch, deleted, checked, renamed] = ["if (!settled.keep) {", "deleteTemplate(saved.environment!, taken.name)", "// Checked. A save under the seal takes its name only once", "await giveName(taken.name);"].map(text => take.indexOf(text));
  assert.ok(branch > 0 && branch < deleted && deleted < checked && checked < renamed, String([branch, deleted, checked, renamed]));
  const notKept = take.slice(branch, checked);
  assert.doesNotMatch(notKept, /renameTemplate|nameChecked|deleteTemplate\(saved\.environment!, name\)/, "neither the rename nor the delete of the earlier save under the name is reached");
  assert.match(notKept, /return "again";[\s\S]*throw new Error\(`Nothing was saved[\s\S]*return true;\n      \}\n\s*$/);
  // The leftover of a save that died between the platform's answer and its check: the next save of the same sandbox deletes it, whatever its age.
  const sandbox = "30420c19-9e0a-4963-8fc4-8f6534ae7124";
  const now = Date.parse("2026-12-06T10:30:00Z");
  const died = uncheckedName(sandbox, now - 20_000);
  assert.deepEqual(leftoverUnchecked([{ key: died, createdAt: "2026-12-06T10:29:40Z" }, { key: "auto-launchpad-279b653c-ce7c64c0", createdAt: "2026-12-06T10:28:00Z" }], sandbox, now), [died]);
  assert.ok(take.indexOf("leftoverUnchecked(await listUnchecked(") < take.indexOf("const pending = uncheckedName(box.id);"), "leftovers go before a new one is taken");
  // What a start says of its disk check and of who made the copy ready.
  assert.match(diskCheckedSaid(2217), /^  disk check passed in 2217 ms: this copy's disk is the one that was saved/);
  assert.equal(madeReadySaid({ kind: "restore", data: "fresh" }, "preparing", 6009), "  made ready by this side's /ready (restore, data fresh) in 6009 ms; the daemon's lock before it was asked: preparing");
  assert.match(madeReadySaid({ kind: "fork", data: "copy" }, undefined, 10), /lock before it was asked: not read$/);
});

test("named-save-never-neither: the earlier save is renamed aside first, the new one takes the name, and only then is the earlier one deleted; a failed rename puts the earlier one back, and the error says which save stands where", async () => {
  const { nameChecked, replacedName } = await import("../src/sandbox.ts");
  const { templateName } = await import("../src/raildev.ts");
  const facts = (name: string) => ({ name, createdAt: "2026-12-06T00:00:00Z", volumeMountPaths: [] });
  // A platform of names: rename refuses a name that is not there ("not found") or one that is taken, as Backboard does.
  const platform = (names: string[], fail: { rename?: (from: string, to: string) => string | undefined; remove?: boolean; exists?: string; goneBeforeRename?: boolean } = {}) => {
    const held = new Set(names);
    const calls: string[] = [];
    return {
      held,
      calls,
      ops: {
        exists: async (name: string) => {
          calls.push(`exists ${name}`);
          if (fail.exists) throw new Error(fail.exists);
          const there = held.has(name);
          if (fail.goneBeforeRename) held.delete(name);
          return there;
        },
        rename: async (from: string, to: string) => {
          calls.push(`rename ${from} -> ${to}`);
          const refused = fail.rename?.(from, to);
          if (refused) throw new Error(refused);
          if (!held.has(from)) throw new Error("raildev GraphQL: Sandbox checkpoint not found");
          if (held.has(to)) throw new Error(`raildev GraphQL: A checkpoint named "${to}" already exists`);
          held.delete(from);
          held.add(to);
          return facts(to);
        },
        remove: async (name: string) => {
          calls.push(`delete ${name}`);
          if (fail.remove) throw new Error("raildev GraphQL: timeout");
          return held.delete(name);
        },
      },
    };
  };
  const aside = "replaced.x.mine";
  // No earlier save: one rename, nothing deleted.
  const fresh = platform(["unchecked.1"]);
  assert.deepEqual(await nameChecked(fresh.ops, "unchecked.1", "mine", aside), { facts: facts("mine"), replaced: false });
  assert.deepEqual(fresh.calls, ["exists mine", "rename unchecked.1 -> mine"], "a first save under a new name asks the list and makes ONE rename: nothing rests on the words of a refusal (d2)");
  assert.deepEqual([...fresh.held], ["mine"]);
  // An earlier save: aside, then the name, then the delete; never a moment with neither.
  const over = platform(["mine", "unchecked.1"]);
  assert.deepEqual(await nameChecked(over.ops, "unchecked.1", "mine", aside), { facts: facts("mine"), replaced: true });
  assert.deepEqual(over.calls, ["exists mine", "rename mine -> replaced.x.mine", "rename unchecked.1 -> mine", "delete replaced.x.mine"]);
  assert.deepEqual([...over.held], ["mine"]);
  // The new one cannot be renamed: the earlier one is put back under the name, nothing is deleted.
  const failed = platform(["mine", "unchecked.1"], { rename: from => (from === "unchecked.1" ? "raildev GraphQL: timeout" : undefined) });
  await assert.rejects(nameChecked(failed.ops, "unchecked.1", "mine", aside), /could not be given the name mine \(raildev GraphQL: timeout\)\. The earlier save was put back: mine is the earlier save, as before\. .*held as unchecked\.1/);
  assert.deepEqual(failed.calls, ["exists mine", "rename mine -> replaced.x.mine", "rename unchecked.1 -> mine", "rename replaced.x.mine -> mine"]);
  assert.deepEqual([...failed.held].sort(), ["mine", "unchecked.1"], "the person still has the earlier save under its name; the new one is a leftover");
  // Nor can the earlier one be put back: it stands under the aside name, startable, and the error names it.
  const twice = platform(["mine", "unchecked.1"], { rename: (from, to) => (to === "mine" ? "raildev GraphQL: timeout" : undefined) });
  await assert.rejects(nameChecked(twice.ops, "unchecked.1", "mine", aside), /could not be put back under it either \(raildev GraphQL: timeout\): the earlier save is kept as replaced\.x\.mine and can be started from under that name/);
  assert.deepEqual([...twice.held].sort(), ["replaced.x.mine", "unchecked.1"]);
  assert.ok(!twice.calls.some(call => call.startsWith("delete")), "nothing is deleted on any failed path");
  // The earlier one cannot be moved aside (not "not found"): nothing is touched.
  const stuck = platform(["mine", "unchecked.1"], { rename: from => (from === "mine" ? "raildev GraphQL: timeout" : undefined) });
  await assert.rejects(nameChecked(stuck.ops, "unchecked.1", "mine", aside), /could not be moved aside for it \(raildev GraphQL: timeout\), so nothing was replaced: mine is still the earlier save/);
  assert.deepEqual(stuck.calls, ["exists mine", "rename mine -> replaced.x.mine"]);
  // The platform cannot say whether the name is taken: nothing is renamed on a guess.
  const blind = platform(["mine", "unchecked.1"], { exists: "raildev GraphQL (502): no data" });
  await assert.rejects(nameChecked(blind.ops, "unchecked.1", "mine", aside), /could not say whether a save named mine already exists \(raildev GraphQL \(502\): no data\), so nothing was renamed/);
  assert.deepEqual(blind.calls, ["exists mine"]);
  assert.deepEqual([...blind.held].sort(), ["mine", "unchecked.1"]);
  // Listed, and deleted by somebody before it could be moved aside: Backboard's own message for it, and only that, reads as nothing to replace.
  const gone = platform(["mine", "unchecked.1"], { goneBeforeRename: true });
  assert.deepEqual(await nameChecked(gone.ops, "unchecked.1", "mine", aside), { facts: facts("mine"), replaced: false });
  assert.deepEqual(gone.calls, ["exists mine", "rename mine -> replaced.x.mine", "rename unchecked.1 -> mine"]);
  // Any other refusal that happens to say "not found" (the environment, say) is NOT read as "no earlier save".
  const other = platform(["mine", "unchecked.1"], { rename: from => (from === "mine" ? "raildev GraphQL (200): Environment not found" : undefined) });
  await assert.rejects(nameChecked(other.ops, "unchecked.1", "mine", aside), /could not be moved aside for it \(raildev GraphQL \(200\): Environment not found\)/);
  assert.deepEqual([...other.held].sort(), ["mine", "unchecked.1"]);
  assert.deepEqual([...stuck.held].sort(), ["mine", "unchecked.1"]);
  // Named, and the earlier one could not be deleted: it is said, under its aside name.
  const kept = platform(["mine", "unchecked.1"], { remove: true });
  assert.deepEqual(await nameChecked(kept.ops, "unchecked.1", "mine", aside), { facts: facts("mine"), replaced: true, asideLeft: aside });
  // The aside name is a template's name, of any asked name, and is neither unchecked nor automatic.
  for (const name of ["mine", "a".repeat(63), `${"a".repeat(48)}.-_`]) {
    const made = replacedName(name, 1_800_000_000_000);
    assert.equal(templateName(made), made);
    assert.ok(made.length <= 63 && made.startsWith("replaced.") && made !== name);
  }
  // In the one place a save is named, nothing deletes the save under the asked name directly.
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  const take = source.slice(source.indexOf("const takeHeld = async"), source.indexOf("if (sealedSave) {\n    // What can be known"));
  assert.doesNotMatch(take, /deleteTemplate\(saved\.environment!, name\)/);
});

test("fork-copies-together: the default order is every fork a copy of the one sealed base; the chain is only behind its switch, and there the first fork is checked after its copies and the siblings are handed over on that", async () => {
  const { forkOrder, wholeTreesShell } = await import("../src/sandbox.ts");
  assert.equal(forkOrder({}), "together");
  assert.equal(forkOrder({ RLOCAL_FORKS_TOGETHER: "1" }), "together");
  assert.equal(forkOrder({ RLOCAL_FORKS_TOGETHER: "0" }), "together", "the earlier switch is no longer read: nothing turns the chain on by being absent");
  assert.equal(forkOrder({ RLOCAL_FORKS_CHAIN: "1" }), "chain");
  assert.equal(forkOrder({ RLOCAL_FORKS_CHAIN: "0" }), "together");
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  const fork = source.slice(source.indexOf("export async function sandboxFork"));
  assert.match(fork, /const chain = forkOrder\(\) === "chain";/);
  assert.doesNotMatch(source, /process\.env\.RLOCAL_FORKS_TOGETHER/);
  // Together: every copy is of the base, and each waits for the base's one after-check.
  assert.match(fork, /const from = chain && !isFirst \? await firstRunning : source\.id;/);
  assert.match(fork, /const moved = from === source\.id \? await baseVouched : undefined;/);
  assert.match(fork, /if \(chain\) copies = 1;/, "only in the chain is the base's check owed after one copy; together, after the last of n");
  // The chain: the first fork's own after-check runs after the last sibling is answered and before its bring-up; a sibling waits on it.
  const [taken, checked, vouchedAt, siblingWaits, broughtUp] = ["await siblingsTaken;", "wholeTreesShell(forkManifest)", "firstVouch(firstMoved);", "const firstMoved = await firstVouched;", "const up = await bringUp(loaded, box, args, sink, saved, {"].map(text => fork.indexOf(text));
  assert.ok(taken > 0 && taken < checked && checked < vouchedAt && vouchedAt < siblingWaits && siblingWaits < broughtUp, String([taken, checked, vouchedAt, siblingWaits, broughtUp]));
  assert.match(fork, /if \(firstMoved\) throw Object\.assign\(new Error\(`the first fork [^`]*was written to while its disk was copied[^`]*`\), \{ notVouched: true \}\);/);
  assert.match(fork, /firstRuns\(undefined\);\n[^\n]*\n\s*firstVouch\(`the first fork/, "a first fork that fails never leaves its siblings waiting, nor vouched");
  // The first fork is asked for its trees alone, against the mark it inherited: it has booted, so its stores are not asked; its manifest stays for its own start.
  const trees = wholeTreesShell();
  assert.match(trees, /why=\$\(whole_closed\) && why=\$\(whole_trees\) && why=\$\(whole_hashes\) && echo "whole=ok" \|\| \{ echo "whole=\$why"; exit 48; \}$/);
  assert.doesNotMatch(trees.split("\n").at(-1)!, /whole_stores|rm -f/);
});

test("capture-one-take: an after-check removes the manifest from the live source, passed or not; a capture's check passes only for a closed manifest whose first line is this sandbox's teardown's, and a vouched tree with a file newer than the mark is a crash image for that tree", async () => {
  const { wholeAfterShell, wholeTreesShell, captureCheckShell, captureDiskSaid, vouchedFor, WHOLE_FILE } = await import("../src/sandbox.ts");
  const { createHash } = await import("node:crypto");
  const root = mkdtempSync(join(tmpdir(), "rlocal-one-take-"));
  const [manifest, tool, work, store] = [join(root, "template-whole"), join(root, "tool"), join(root, "work"), join(root, "store")];
  for (const dir of [tool, work, store, join(work, ".railway", "local")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(tool, ".rlocal-sync"), "synced\n");
  mkdirSync(join(tool, "node_modules"));
  writeFileSync(join(tool, "cli.ts"), "rlocal\n");
  writeFileSync(join(work, "app.txt"), "the work\n");
  writeFileSync(join(work, ".gitignore"), ".railway/local\n");
  const git = (...args: string[]) => spawnSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  assert.equal(git("commit", "-q", "-m", "work").status, 0);
  // The shells, on this machine: the sandbox's paths stood in for, GNU `head -n -1` stood in for.
  const here = (shell: string) => `head() { if [ "$2" = "-1" ]; then sed '$d' "$3"; else command head "$@"; fi; }\n${shell.replaceAll(WHOLE_FILE, manifest).replaceAll("/opt/rlocal", tool).replaceAll("/work/app", work)}`;
  const run = (shell: string) => spawnSync("sh", ["-c", here(shell)], { encoding: "utf8" });
  const signals = (ran: { stdout: string }) => ran.stdout.split("\n").filter(line => line.startsWith("\x1e")).map(line => line.slice(1));
  const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
  const count = (dir: string) => Number(spawnSync("sh", ["-c", `find "${dir}" -xdev -type f ! -path '*/.railway/local/*' | wc -l`], { encoding: "utf8" }).stdout.trim());
  const trees = vouchedFor("app", "capture").trees.map(tree => tree.replace("/opt/rlocal", tool).replace("/work/app", work));
  // A manifest as a save writes it, of now: everything on the disk is older than its mark.
  const write = (first: string, stores: string[] = []) => {
    spawnSync("sleep", ["1.1"]);
    writeFileSync(`${manifest}.at`, "");
    const body = [first, ...trees.map(tree => `tree ${existsSync(tree) ? count(tree) : 0} ${tree}`), ...stores.map(path => `store ${path}`), `hash ${sha(readFileSync(join(tool, "cli.ts")))} ${join(tool, "cli.ts")}`].map(line => `${line}\n`).join("");
    writeFileSync(manifest, `${body}end ${sha(body)}\n`);
    spawnSync("sleep", ["1.1"]);
  };

  // (i) The after-check on the source: it passes, and the manifest and its mark are gone from the live disk.
  const after = wholeAfterShell("app", { trees: [], stores: [] });
  assert.ok(after.trimEnd().split("\n").at(-2) === 'rm -f "$M" "$M.at"', "removed after the answer is known, before it is said");
  write("save box-1 named");
  const passed = run(after);
  assert.equal(passed.stdout.trim(), "whole=ok", passed.stderr);
  assert.ok(!existsSync(manifest) && !existsSync(`${manifest}.at`), "a manifest vouches for the one take it was written for");
  // It fails: said, exit 48, and the manifest is gone all the same (it vouches for nothing).
  write("save box-1 named");
  writeFileSync(join(tool, "cli.ts"), "rewritten while the disk was taken\n");
  const movedAfter = run(after);
  assert.equal(movedAfter.status, 48);
  assert.match(movedAfter.stdout, /^whole=.*cli\.ts was written after the disk was synced for the save/);
  assert.ok(!existsSync(manifest) && !existsSync(`${manifest}.at`));
  // A listed file that cannot be read when the check hashes them all has no line from the one hashing: refused, by
  // name (not passed for want of a line). Its mode was changed before the mark, so nothing is "newer": only the hash can tell (the mark is set again after the change).
  git("checkout", "-q", "--", ".");
  writeFileSync(join(tool, "cli.ts"), "rlocal\n");
  write("save box-1 named");
  spawnSync("chmod", ["000", join(tool, "cli.ts")]);
  spawnSync("sleep", ["1.1"]);
  writeFileSync(`${manifest}.at`, "");
  spawnSync("sleep", ["1.1"]);
  const unread = run(after);
  spawnSync("chmod", ["644", join(tool, "cli.ts")]);
  assert.equal(unread.status, 48, unread.stderr);
  assert.match(unread.stdout, /^whole=.*cli\.ts is not what was saved$/m);
  assert.match(unread.stderr, /hashes_ms=/, "it was the hashing step that refused");
  assert.doesNotMatch(unread.stderr, /stores_ms=/);
  // The chain's check on the first fork, a booted copy: a store written by its boot is not asked, a tree is; the manifest stays.
  write("save box-1 fork", [store]);
  writeFileSync(join(store, "metadata.db"), "rewritten at boot");
  assert.equal(run(wholeTreesShell()).stdout.trim(), "whole=ok");
  assert.ok(existsSync(manifest) && existsSync(`${manifest}.at`), "the copy's own start checks it next");
  writeFileSync(join(work, "app.txt"), "written in the first fork while its copies were taken\n");
  const firstMoved = run(wholeTreesShell());
  assert.equal(firstMoved.status, 48);
  assert.match(firstMoved.stdout, /^whole=.*app\.txt was written after the disk was synced for the save/);
  git("checkout", "-q", "--", "app.txt");

  // (ii) A capture's check. No manifest at all: a crash image, every remedy.
  const check = captureCheckShell("app", "box-1");
  const marker = join(tool, ".rlocal-sync");
  const reset = () => {
    writeFileSync(marker, "synced\n");
    mkdirSync(join(tool, "node_modules"), { recursive: true });
  };
  for (const file of [manifest, `${manifest}.at`]) rmSync(file, { force: true });
  let ran = run(check);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(signals(ran), ["disk crash-image it holds no manifest of a save"]);
  assert.ok(!existsSync(marker) && !existsSync(join(tool, "node_modules")), "rlocal's tree is sent again, what was installed beside it is installed again");
  // An earlier save's or fork's manifest left on the disk, closed and matching: not this capture's.
  for (const first of ["save box-1 fork", "save box-1 named", "save box-1 automatic", "save box-2 capture"]) {
    reset();
    write(first);
    ran = run(check);
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(signals(ran).length, 1);
    assert.match(signals(ran)[0]!, new RegExp(`^disk crash-image its manifest is not this capture's: its first line is '${first}', and a capture of this sandbox by its teardown step says 'save box-1 capture'$`));
    assert.ok(!existsSync(marker));
  }
  // The platform does not say which sandbox the capture is of: no manifest can be shown to be its own.
  reset();
  write("save box-1 capture");
  assert.match(signals(run(captureCheckShell("app", "")))[0]!, /^disk crash-image the platform does not say which sandbox this capture is of/);
  // This capture's own, and nothing newer than its mark: whole, and nothing is removed.
  reset();
  write("save box-1 capture");
  // (rlocal's own state under the workspace is nobody's work: the copy's daemon writes it at boot, and it is not judged.)
  writeFileSync(join(work, ".railway", "local", "state.json"), "{}\n");
  ran = run(check);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(signals(ran), [`disk whole trees=${trees.length} hashes=1`]);
  assert.ok(existsSync(marker) && existsSync(join(tool, "node_modules")));
  // (ii-b) The teardown step's own record beside the manifest wins (docs/speed/loop.md, the third slot).
  const record = join(root, "teardown.json");
  const step = (name: string, ok: boolean) => ({ step: name, ok, ms: 12, detail: ok ? "done" : 'could not: "step":"sync","ok":true is only text here' });
  const recorded = (steps: Array<{ step: string; ok: boolean }>, more: Record<string, unknown> = { finishedAt: "2026-12-06T17:00:09.000Z" }, sandboxId = "box-1") => writeFileSync(record, `${JSON.stringify({ kind: "rlocal.teardown", startedAt: "2026-12-06T17:00:00.000Z", ...more, sandboxId, steps }, null, 2)}\n`);
  const four = ["snapshot", "containers", "sync", "whole"];
  // Four good steps and a closed manifest of this sandbox: vouched, and not a word of failure, whatever the platform's listing calls the step.
  recorded(four.map(name => step(name, true)));
  ran = run(check);
  assert.deepEqual(signals(ran), [`disk whole trees=${trees.length} hashes=1`]);
  assert.doesNotMatch(captureDiskSaid(signals(ran)[0]!)!.say, /did not|fail|cut short/);
  // A step that did not end well: not vouched, the step is named, though the very same sound manifest is on the disk.
  for (const failed of four) {
    reset();
    recorded(four.slice(0, four.indexOf(failed) + 1).map(name => step(name, name !== failed)));
    ran = run(check);
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(signals(ran), [`disk crash-image its teardown step's own record says the ${failed} step did not end well, so nothing is vouched for whatever manifest is on the disk`]);
    assert.ok(!existsSync(marker), "a crash image has every remedy");
    assert.equal(captureDiskSaid(signals(ran)[0]!)!.whole, false);
  }
  // Cut short: begun and never finished. The record is the older and safer word.
  reset();
  recorded(four.slice(0, 2).map(name => step(name, true)), {});
  assert.deepEqual(signals(run(check)), ["disk crash-image its teardown step's own record says it was cut short before its sync step ended, so nothing is vouched for whatever manifest is on the disk"]);
  reset();
  recorded(four.map(name => step(name, true)), {});
  assert.match(signals(run(check))[0]!, /^disk crash-image its teardown step's own record says it was cut short after its last step, before it was closed/);
  // A record of another sandbox (a sandbox resumed from a capture carries its earlier life's), or one that names none: not this capture's word; the manifest decides.
  reset();
  write("save box-1 capture");
  recorded([step("snapshot", false)], {}, "box-0");
  assert.deepEqual(signals(run(check)), ["prepare-record ignored", `disk whole trees=${trees.length} hashes=1`], "said once that a record was there and was not this capture's");
  writeFileSync(record, "not json");
  assert.deepEqual(signals(run(check)), ["prepare-record ignored", `disk whole trees=${trees.length} hashes=1`]);
  assert.ok(readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8").includes('mark("resume:record-ignored", { box: box.id });'));
  rmSync(record);
  // The resume says it once: the opening line no longer repeats the platform's word for the step.
  const resumeSource = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.doesNotMatch(resumeSource, /The sandbox's own teardown step did not finish/);
  assert.ok(resumeSource.includes('if (resumed.prepare) mark("resume:platform-prepare", { said: resumed.prepare });'));
  // (iii) A file in rlocal's tree newer than the mark: a crash image for that tree alone.
  writeFileSync(join(tool, "late.ts"), "written after the prepare's mark\n");
  ran = run(check);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(signals(ran), [`disk crash-tree ${tool} ${join(tool, "late.ts")}`]);
  assert.ok(!existsSync(marker) && !existsSync(join(tool, "node_modules")));
  rmSync(join(tool, "late.ts"));
  // A file in the workspace newer than the mark: git decides. Whole: kept.
  reset();
  write("save box-1 capture");
  writeFileSync(join(work, "late.txt"), "written after the prepare's mark\n");
  ran = run(check);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(signals(ran), [`disk crash-tree ${work} ${join(work, "late.txt")}`]);
  assert.ok(existsSync(marker), "rlocal's tree is not touched for the workspace's sake");
  // Not whole (an object is gone): refused as a stale workspace, for the caller to rebuild from the export.
  const object = spawnSync("sh", ["-c", `find "${join(work, ".git", "objects")}" -type f | grep -v /pack/ | head -n 20`], { encoding: "utf8" }).stdout.trim().split("\n");
  for (const file of object) rmSync(file, { force: true });
  ran = run(check);
  assert.equal(ran.status, 46);
  assert.deepEqual(signals(ran), [`disk crash-tree ${work} ${join(work, "late.txt")}`, "stale workspace"]);

  // (iv) What is said: the pass line names what was checked and what was not; a tree's line names its remedy.
  const whole = captureDiskSaid("disk whole trees=6 hashes=200")!;
  assert.equal(whole.whole, true);
  assert.match(whole.say, /its own teardown step's: closed, of this sandbox.*no file in 6 vouched trees.*the 200 files it hashed are what it saved\. Not checked: .*the data stores/);
  const toolTree = captureDiskSaid("disk crash-tree /opt/rlocal /opt/rlocal/src/late.ts")!;
  assert.deepEqual([toolTree.whole, toolTree.tree, toolTree.why], [false, "/opt/rlocal", "/opt/rlocal/src/late.ts"]);
  assert.match(toolTree.say, /crash image for \/opt\/rlocal \(\/opt\/rlocal\/src\/late\.ts was written after the teardown step found the disk still\): rlocal's own tree is sent again/);
  assert.match(captureDiskSaid("disk crash-tree /work/app /work/app/a b.txt")!.say, /the workspace is kept only if git finds it whole/);
  assert.match(captureDiskSaid("disk crash-tree /root/.profile /root/.profile")!.say, /it is used as the disk holds it/);
  assert.match(captureDiskSaid("disk crash-tree /work/app not-vouched-by-the-manifest")!.say, /the capture's manifest does not vouch for it/);
  assert.match(captureDiskSaid("disk crash-image it holds no manifest of a save")!.say, /crash image, not a save \(it holds no manifest of a save\)/);
  assert.equal(captureDiskSaid("disk-checked 12"), undefined);
  // The teardown step writes the first line the check asks for, with the sandbox's own id.
  const { teardownWholeShell } = await import("../src/sandbox.ts");
  assert.match(teardownWholeShell("app", "box-1"), /echo "save box-1 capture"/);
  // And the start hands the check the sandbox the platform says the capture is of.
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.match(source, /first: fromCapture \? captureCheckShell\(loaded\.plan\.slug, fromCapture\.from\) :/);
  rmSync(root, { recursive: true, force: true });
});

test("ready-data-unknown: the client reads the daemon's third word and prints it; unknown is never taken as fresh, by the flag it sends or by anything it reads", async () => {
  const { dataSaid, dataIsFresh, readyDataOf, madeReadySaid, startDataShell } = await import("../src/sandbox.ts");
  // The one rule: only fresh is fresh.
  assert.deepEqual(["same", "copy", "fresh", "unknown", undefined, ""].map(word => dataIsFresh(word)), [false, false, true, false, false, false]);
  assert.equal(dataSaid({ data: "unknown" }), "unknown");
  assert.equal(dataSaid({ data: "unknown", freshData: true }), "unknown", "the word wins over the old flag");
  // What the daemon answered: its word, on whose word, and why.
  const why = "the disk is an automatic template's and no record of this sandbox's start says what postgres's mounted volume holds";
  assert.deepEqual(readyDataOf({ data: { is: "unknown", by: "disk", why } }, "copy"), { is: "unknown", by: "disk", why });
  assert.deepEqual(readyDataOf({ data: { is: "fresh", by: "caller", why: "the caller said so" } }, "fresh"), { is: "fresh", by: "caller", why: "the caller said so" });
  // A daemon that does not say, or says a word this side does not know: not guessed at, and never fresh by default.
  assert.deepEqual(readyDataOf({}, "copy"), { is: "copy", by: "not said by the daemon" });
  assert.deepEqual(readyDataOf({ data: { is: "brand-new", by: "disk" } }, "copy"), { is: "copy", by: "not said by the daemon" });
  assert.deepEqual(readyDataOf({ data: "fresh" }, undefined), { is: "unknown", by: "not said by the daemon" });
  assert.deepEqual(readyDataOf(undefined), { is: "unknown", by: "not said by the daemon" });
  // The printed line: the same beginning as before, and unknown said in words with what it means.
  assert.equal(madeReadySaid({ kind: "restore", data: "fresh", by: "caller" }, "preparing", 6009), "  made ready by this side's /ready (restore, data fresh) in 6009 ms; the daemon's lock before it was asked: preparing");
  const unknown = madeReadySaid({ kind: "restore", data: "unknown", by: "disk", why }, "preparing", 2000);
  assert.ok(unknown.startsWith("  made ready by this side's /ready (restore, data unknown) in 2000 ms; the daemon's lock before it was asked: preparing; the data is unknown (the daemon read the disk: the disk is an automatic template's"));
  assert.match(unknown, /it is not taken as fresh, and what ran once on the source's data is not run again$/);
  assert.match(madeReadySaid({ kind: "fork", data: "copy", by: "disk", why: "every store holds the data the disk was copied with" }, "preparing", 5), /; the daemon read the data from the disk: every store holds the data the disk was copied with$/);
  // The start's own record may carry the word; the request sends the fresh flag only for fresh.
  assert.match(startDataShell("app", "box-1", "unknown"), /"data":"unknown"/);
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.match(source, /\.\.\.\(dataIsFresh\(dataSaid\(ready\)\) \? \{ freshData: true \} : \{\}\), data: dataSaid\(ready\), start: false/);
  assert.match(source, /const data = readyDataOf\(answer\.reply, dataSaid\(ready\)\);/);
  assert.doesNotMatch(source, /freshData: true \} : \{\}\)[^\n]*!== "copy"|=== "unknown" \? "fresh"/, "nowhere is anything but fresh turned into fresh");
});

test("which seal a time was measured under is the daemon's own word: the client sends a kind only when asked by name, and records what the daemon says it took", async () => {
  const { sealAsked, sealTook } = await import("../src/sandbox.ts");
  assert.deepEqual(sealAsked({}), {});
  assert.deepEqual(sealAsked({ RLOCAL_SEAL: "stop" }), { kind: "stop" });
  assert.deepEqual(sealAsked({ RLOCAL_SEAL: " freeze " }), { kind: "freeze" });
  assert.deepEqual(sealAsked({ RLOCAL_SEAL: "1" }), {}, "an unknown word asks for nothing: the daemon's default stands");
  assert.deepEqual(sealTook({ frozen: { durable: ["postgres"] } }), { seal: "freeze" });
  assert.deepEqual(sealTook({}), { seal: "stop" });
  assert.deepEqual(sealTook(undefined), { seal: "stop" });
  assert.deepEqual(sealTook({ fellBack: "web has a volume that is not a store" }), { seal: "stop", fellBack: "web has a volume that is not a store" });
  assert.deepEqual(sealTook({ frozen: { durable: [] }, fellBack: "x" }), { seal: "stop", fellBack: "x" }, "a seal that fell back is a stop, whatever else the answer carries");
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.equal(source.split('mark("seal:steps", { steps: stepsSaid(').length - 1, 2);
  assert.equal(source.split("...sealTook(").length - 1, 2, "both places a seal is asked for record which seal was taken");
});

// ---- what the sweep harness makes of what it reads (test/harness/sweep-facts.ts) ----

const sweepBase = { db: { marker: "1", dump: "aaaa inserts=10" }, cache: { marker: "written-just-before-the-seal", sum: "cccc" }, bucket: { marker: "1", sum: "bbbb" } };

test("sweep facts: a fork's stores are the base's only when the marker is in each and every sum is equal; a value that could not be read is never equal", () => {
  assert.equal(sameStores(sweepBase, structuredClone(sweepBase)).ok, true);
  assert.match(sameStores(sweepBase, structuredClone(sweepBase)).text, /marker row there; dump aaaa inserts=10; cache key there, sum cccc; bucket object there, sum bbbb/);
  assert.equal(sameStores(sweepBase, { ...sweepBase, db: { marker: "0", dump: "aaaa inserts=10" } }).ok, false, "the marker row is missing");
  assert.equal(sameStores(sweepBase, { ...sweepBase, db: { marker: "1", dump: "aaaa inserts=9" } }).ok, false, "one insert fewer");
  assert.equal(sameStores(sweepBase, { ...sweepBase, cache: { marker: "", sum: "cccc" } }).ok, false);
  assert.equal(sameStores(sweepBase, { ...sweepBase, bucket: { marker: "1", sum: "dddd" } }).ok, false);
  const unread = { ...sweepBase, db: { marker: "1", dump: "FAILED: timeout" } };
  assert.equal(sameStores(unread, structuredClone(unread)).ok, false, "two failures to read are not two equal dumps");
  const nothing = { ...sweepBase, cache: { marker: "written-just-before-the-seal", sum: "e3b0c44298fc1c14" } };
  assert.equal(sameStores(nothing, structuredClone(nothing)).ok, false, "the sum of no keys on both sides is a scan that read nothing, not two equal caches");
  const light = { ...sweepBase, db: { marker: "1", dump: "not read (light)" } };
  assert.equal(sameStores(light, structuredClone(light)).ok, false);
  assert.equal(sameStores(undefined, sweepBase).ok, false);
  assert.equal(sameStores(sweepBase, undefined).ok, false);
  // A slice without a cache or a bucket: absent on both sides is equal, and said; absent on one side is not.
  const apiOnly = { db: sweepBase.db, cache: { absent: true }, bucket: { absent: true } };
  assert.equal(sameStores(apiOnly, structuredClone(apiOnly)).ok, true);
  assert.match(sameStores(apiOnly, structuredClone(apiOnly)).text, /no cache in the slice; no bucket in the slice/);
  assert.equal(sameStores(apiOnly, sweepBase).ok, false);
  assert.equal(sameStores(sweepBase, apiOnly).ok, false, "the base has a cache and the fork has none");
});

test("sweep facts: after a freeze a copy's Postgres must say it recovered and accepts connections; the redo is recorded, not judged", () => {
  const frozen = "LOG:  database system was interrupted; last known up at 2026-12-06 10:57:56 UTC\nLOG:  database system was not properly shut down; automatic recovery in progress\nLOG:  redo starts at 0/1A2B3C\nLOG:  redo done at 0/1A2B40\nLOG:  database system is ready to accept connections";
  assert.deepEqual(startedSaid(frozen, "freeze"), { ok: true, recovered: true, redo: "ran and ended", text: "recovered, accepting connections, redo ran and ended" });
  const clean = "LOG:  database system was shut down at 2026-12-06 10:57:56 UTC\nLOG:  database system is ready to accept connections";
  assert.equal(startedSaid(clean, "freeze").ok, false, "a clean start is not what a frozen copy's database does: the copy is not of a frozen store");
  assert.equal(startedSaid(clean, "stop").ok, true);
  assert.equal(startedSaid(frozen, "stop").ok, true, "a stop that recovered is said, not failed");
  assert.equal(startedSaid(frozen, "stop").recovered, true);
  assert.equal(startedSaid("LOG:  database system was interrupted", "freeze").ok, false, "never became ready");
  assert.equal(startedSaid("FAILED: no such container", "freeze").ok, false);
  assert.equal(startedSaid(undefined, "stop").ok, false);
  assert.equal(startedSaid("redo is not required\nready to accept connections\nnot properly shut down", "freeze").redo, "not required");
});

test("sweep facts: git is sound when fsck --full exits 0 and status can be read", () => {
  assert.equal(gitSound({ fsck: "0", status: "0\n3\nabcd", head: "1234567", branch: "b" }).ok, true);
  assert.match(gitSound({ fsck: "0", status: "0\n3\nabcd", head: "1234567", branch: "b" }).text, /fsck --full exit 0; status exit 0, 3 line\(s\), sum abcd; b at 1234567/);
  assert.equal(gitSound({ fsck: "1\nerror: object file .git/objects/ab/cd is empty", status: "0\n0\nx" }).ok, false);
  assert.equal(gitSound({ fsck: "0", status: "128\n1\nx" }).ok, false);
  assert.equal(gitSound(undefined).ok, false);
  assert.equal(gitSound({ fsck: "FAILED: timeout", status: "0\n0\nx" }).ok, false);
});

test("sweep facts: the base's workload is the same processes after a freeze (start time and pid unchanged); a restarted or missing container is named", () => {
  const before = "/app-api-1 running 2026-12-06T10:00:00Z 411;/app-db-1 running 2026-12-06T10:00:01Z 380;";
  assert.deepEqual(sameProcesses(before, before), { same: true, count: 2, changed: [], jobs: [] });
  const restarted = "/app-api-1 running 2026-12-06T10:09:00Z 911;/app-db-1 running 2026-12-06T10:00:01Z 380;";
  const said = sameProcesses(before, restarted);
  assert.equal(said.same, false);
  assert.deepEqual(said.changed, ["app-api-1: running since 2026-12-06T10:00:00Z pid 411 -> running since 2026-12-06T10:09:00Z pid 911"]);
  assert.equal(sameProcesses(before, "/app-db-1 running 2026-12-06T10:00:01Z 380;").same, false);
  assert.match(sameProcesses(before, "/app-db-1 running 2026-12-06T10:00:01Z 380;").changed[0]!, /app-api-1: .* -> gone/);
  assert.equal(sameProcesses(before, before.replace("running 2026-12-06T10:00:01Z 380", "paused 2026-12-06T10:00:01Z 380")).same, false, "still paused is not the same as running");
  assert.equal(sameProcesses("", "").same, false, "nothing read is not 'the same'");
  assert.equal(sameProcesses(undefined, before).same, false);
});

test("sweep facts: a job run by a schedule is not one of 'the same processes'; one that started meanwhile is listed apart with its time, placed against the seal", () => {
  // Run 30 B: the fixture's cron job had never run before the seal and had run by the read after the unseal.
  const before = "/app-api-1 running 2026-12-06T14:28:33Z 3763 -;/app-trending-1 created 0001-01-01T00:00:00Z 0 job;";
  const after = "/app-api-1 running 2026-12-06T14:28:33Z 3763 -;/app-trending-1 exited 2026-12-06T14:30:41.167Z 0 job;";
  const said = sameProcesses(before, after);
  assert.deepEqual(said, { same: true, count: 1, changed: [], jobs: [{ name: "app-trending-1", started: "2026-12-06T14:30:41.167Z" }] });
  assert.deepEqual(sameProcesses(before, before).jobs, [], "a job that did not start is not listed");
  assert.equal(sameProcesses(before, after.replace("3763 -", "9000 -")).same, false, "a long-running container that changed still fails beside a job");
  assert.equal(sameProcesses("/app-trending-1 created 0001-01-01T00:00:00Z 0 job;", "/app-trending-1 created 0001-01-01T00:00:00Z 0 job;").same, false, "only jobs read is not 'the same processes'");
  const asked = Date.parse("2026-12-06T14:29:23.800Z");
  const answered = Date.parse("2026-12-06T14:30:41.347Z");
  const inside = jobsSaid(said.jobs, asked, answered);
  assert.equal(inside.inside, 1);
  assert.match(inside.text, /INSIDE the seal: 77367 ms after it was asked, 180 ms before the unseal answered/);
  assert.match(jobsSaid(said.jobs, asked, answered - 1000).text, /820 ms AFTER the unseal answered/);
  assert.equal(jobsSaid(said.jobs, asked, answered - 1000).inside, 0);
  assert.match(jobsSaid(said.jobs, answered, answered + 5).text, /BEFORE the seal was asked/);
  assert.match(jobsSaid(said.jobs, undefined, answered).text, /seal's times were not read/);
  assert.deepEqual(jobsSaid([], asked, answered), { inside: 0, text: "no job started" });
});

test("sweep facts: a fork's check says how long after its up it was asked; a first fail asked again stays a fail with both kept", () => {
  const up = Date.parse("2026-12-06T14:31:53.500Z");
  assert.deepEqual(checkTold({ check: "23 of 23 checks passed", checkAt: "2026-12-06T14:31:56.000Z" }, up), { ok: true, text: "check 23 of 23, asked 2.5 s after its up returned" });
  const twice = checkTold({ check: "✗ web\n4 of 23 checks failed", checkAt: "2026-12-06T14:31:56.000Z", checkAgain: "23 of 23 checks passed" }, up);
  assert.equal(twice.ok, false, "a pass on the second ask does not re-score the first");
  assert.match(twice.text, /4 of 23 FAILED, asked 2\.5 s after its up returned; asked again 30 s later: check 23 of 23/);
  assert.match(checkTold({ check: "4 of 23 checks failed", checkAgain: "2 of 23 checks failed" }, undefined).text, /time not read; asked again 30 s later: check: 2 of 23 FAILED/);
  assert.equal(checkTold(undefined, up).ok, false);
});

test("sweep facts: rlocal check's own count is n of n, or it is not a pass", () => {
  assert.deepEqual(checkCount("  7 of 7 checks passed"), { ok: true, text: "check 7 of 7" });
  assert.equal(checkCount("  ✗ api health\n  1 of 7 checks failed").ok, false);
  assert.match(checkCount("  1 of 7 checks failed").text, /1 of 7 FAILED/);
  assert.equal(checkCount("").ok, false);
  assert.equal(checkCount(undefined).ok, false);
  assert.equal(checkCount("0 of 0 checks passed").ok, false, "no check is not every check");
  assert.equal(checkCount("FAILED: timeout").ok, false);
});

test("sweep facts: a sandbox the platform made from this run's base or forks that no record names is counted as left behind; others' sandboxes are not", () => {
  const live = [
    { id: "base", status: "RUNNING", sourceSandboxId: null },
    { id: "f1", status: "RUNNING", sourceSandboxId: "base" },
    { id: "f2", status: "RUNNING", sourceSandboxId: "f1" },
    { id: "stray", status: "CREATING", sourceSandboxId: "base" },
    { id: "stray2", status: "RUNNING", sourceSandboxId: "f1" },
    { id: "other", status: "RUNNING", sourceSandboxId: "someone-elses" },
    { id: "plain", status: "RUNNING", sourceSandboxId: null },
  ];
  assert.deepEqual(leftBehind(live, "base", ["f1", "f2"]), [{ id: "stray", status: "CREATING", from: "base" }, { id: "stray2", status: "RUNNING", from: "f1" }]);
  assert.deepEqual(leftBehind(live.filter(sandbox => !sandbox.id.startsWith("stray")), "base", ["f1", "f2"]), []);
});

test("sweep facts: a default pass is the freeze only with no RLOCAL_SEAL anywhere and the daemon's own word; a pass that names a seal must have been answered with it", () => {
  const frozen = { seal: "freeze" };
  assert.equal(sealShown({ clientEnv: undefined, daemonEnv: [], mark: frozen }).ok, true);
  assert.equal(sealShown({ clientEnv: "freeze", daemonEnv: [], mark: { seal: "freeze", asked: "freeze" } }).ok, false, "a freeze asked for by name is not the default shown");
  assert.equal(sealShown({ clientEnv: undefined, daemonEnv: ["freeze"], mark: frozen }).ok, false, "nor one forced on the daemon");
  assert.equal(sealShown({ clientEnv: undefined, daemonEnv: undefined, mark: frozen }).ok, false, "the daemon's environment not read is not 'unset'");
  assert.equal(sealShown({ clientEnv: undefined, daemonEnv: [], mark: { seal: "stop", fellBack: "web has a volume that is not a store" } }).ok, false);
  assert.match(sealShown({ clientEnv: undefined, daemonEnv: [], mark: { seal: "stop", fellBack: "web has a volume" } }).text, /took: stop \(fell back: web has a volume\)/);
  assert.equal(sealShown({ clientEnv: undefined, daemonEnv: [], mark: undefined }).ok, false);
  assert.equal(sealShown({ asked: "stop", clientEnv: "stop", daemonEnv: [], mark: { seal: "stop", asked: "stop" } }).ok, true);
  assert.equal(sealShown({ asked: "stop", clientEnv: "stop", daemonEnv: [], mark: { seal: "freeze", asked: "stop" } }).ok, false, "the daemon ignored the kind: this pass is not the stop's");
  assert.equal(sealShown({ asked: "stop", clientEnv: undefined, daemonEnv: [], mark: { seal: "stop" } }).ok, false);
});

test("sweep facts: the script's one JSON line is read from among whatever else the exec printed", () => {
  assert.deepEqual(factsOf('warning: x\n{"db":{"absent":true}}\n'), { db: { absent: true } });
  assert.equal(factsOf("no json here"), undefined);
  assert.equal(factsOf("{broken"), undefined);
});

test("one-manifest-per-take: a save and a fork of one base overlap (run 30-D): each take's check reads and removes its own manifest only, a save is never vouched by a fork's, and a copy removes every take's but its own", async () => {
  const { wholeAfterShell, wholeCheckShell, captureCheckShell, vouchedFor, manifestFile, saveToken, forkToken, baseNotVouchedSaid, WHOLE_FILE } = await import("../src/sandbox.ts");
  const { createHash } = await import("node:crypto");
  // The names: a save's by the name it is started from by, a fork's by its command's own token; a capture's is the one file.
  const [S, F] = [manifestFile("save", saveToken("auto-app-279b653c-ce7c64c0")), manifestFile("fork", "abc123")];
  assert.match(S, /^\/work\/\.rlocal\/template-whole\.save\.[0-9a-f]{12}$/);
  assert.equal(F, "/work/.rlocal/template-whole.fork.abc123");
  assert.equal(manifestFile("save", saveToken("auto-app-279b653c-ce7c64c0")), S, "a start from the name finds the save's own");
  assert.notEqual(manifestFile("save", saveToken("another-name")), S);
  assert.notEqual(forkToken(), forkToken());
  assert.equal(manifestFile("fork", "../x;rm"), `${WHOLE_FILE}.fork.xrm`, "a token is letters and digits");

  const root = mkdtempSync(join(tmpdir(), "rlocal-per-take-"));
  const [legacy, tool, work] = [join(root, "template-whole"), join(root, "tool"), join(root, "work")];
  for (const dir of [tool, work]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(tool, "cli.ts"), "the tool\n");
  const at = (file: string) => file.replace(WHOLE_FILE, legacy);
  const here = (shell: string) => `head() { if [ "$2" = "-1" ]; then sed '$d' "$3"; else command head "$@"; fi; }\n${shell.replaceAll(WHOLE_FILE, legacy).replaceAll("/opt/rlocal", tool).replaceAll("/work/app", work).replaceAll("date +%s%N", "date +%s")}`;
  const run = (shell: string) => spawnSync("sh", ["-c", here(shell)], { encoding: "utf8" });
  const signals = (ran: { stdout: string }) => ran.stdout.split("\n").filter(line => line.startsWith("\x1e")).map(line => line.slice(1));
  const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
  // A take's manifest as wholeWriteShell writes it, of now: its mark, then the body, closed.
  const write = (file: string, first: string) => {
    spawnSync("sleep", ["1.1"]);
    writeFileSync(`${at(file)}.at`, "");
    const body = [first, `tree 1 ${tool}`, `hash ${sha(readFileSync(join(tool, "cli.ts")))} ${join(tool, "cli.ts")}`].map(line => `${line}\n`).join("");
    writeFileSync(at(file), `${body}end ${sha(body)}\n`);
    spawnSync("sleep", ["1.1"]);
  };
  const there = (file: string) => existsSync(at(file)) && existsSync(`${at(file)}.at`);
  const vouched = { trees: [tool], stores: [] };
  const [afterSave, afterFork] = [wholeAfterShell("app", vouched, S), wholeAfterShell("app", vouched, F)];

  // (i) Run 30-D's order: the save asks, the fork writes its manifest, the save's check, the fork's check. Both pass.
  write(S, "save box-1 automatic");
  write(F, "save box-1 fork");
  const saveChecked = run(afterSave);
  assert.equal(saveChecked.stdout.trim(), "whole=ok", saveChecked.stderr);
  assert.ok(!there(S), "the save's check removes the save's own");
  assert.ok(there(F), "and leaves the fork's, which is in flight");
  const forkChecked = run(afterFork);
  assert.equal(forkChecked.stdout.trim(), "whole=ok", forkChecked.stderr);
  assert.ok(!there(F));

  // (ii) The negative: the save's own manifest is absent and a fork's is present. The save fails, in the true words, and the fork's is not touched.
  write(F, "save box-1 fork");
  const noOwn = run(afterSave);
  assert.equal(noOwn.status, 48);
  assert.match(noOwn.stdout.trim(), /^whole=the manifest of this take is not on the disk \(template-whole\.save\.[0-9a-f]{12}\); another take is on it \(template-whole\.fork\.abc123\), which vouches for nothing here$/);
  assert.ok(there(F), "a check never removes another take's manifest");
  assert.equal(run(afterFork).stdout.trim(), "whole=ok");
  // With nothing else on the disk the words name the one file.
  assert.equal(run(afterSave).stdout.trim(), `whole=the manifest of this take is not on the disk (${S.split("/").at(-1)})`);

  // (iii) What 30-D could not have seen: a write after the save asked and before the fork wrote. The save fails; the fork, whose disk holds the write, passes.
  write(S, "save box-1 automatic");
  writeFileSync(join(tool, "cli.ts"), "written while the save's disk was taken\n");
  write(F, "save box-1 fork");
  const savedOverWrite = run(afterSave);
  assert.equal(savedOverWrite.status, 48);
  assert.match(savedOverWrite.stdout, /^whole=.*cli\.ts was written after the disk was synced for the save/);
  assert.equal(run(afterFork).stdout.trim(), "whole=ok");

  // (iv) In a copy of the save's take: its own manifest is checked; the fork's and the one file left from before are removed; its own becomes the disk's.
  write(legacy, "save box-0 capture");
  write(S, "save box-1 automatic");
  write(F, "save box-1 fork");
  const copy = run(wholeCheckShell(false, S));
  assert.equal(copy.status, 0, copy.stderr);
  assert.match(signals(copy)[0] ?? "", /^disk-checked \d+$/);
  assert.ok(!existsSync(at(F)) && !existsSync(`${at(F)}.at`), "another take's manifest in a copy is removed");
  assert.ok(there(S), "its own stays: a copy of this copy is checked against it");
  assert.ok(!existsSync(legacy) && !existsSync(`${legacy}.at`), "the one file every take once shared is another take's too; the daemon reads the kind from the take's own file");
  // Asked again (the same start, repeated): the same answer.
  assert.equal(run(wholeCheckShell(false, S)).status, 0);
  // A copy without its own: refused, though a fork's and a capture's lie there; both are removed and neither vouched.
  rmSync(at(S));
  write(F, "save box-1 fork");
  const stale = run(wholeCheckShell(false, S));
  assert.equal(stale.status, 45);
  assert.match(signals(stale)[0]!, /^stale disk the manifest of this take is not on the disk \(template-whole\.save\.[0-9a-f]{12}\)$/);
  assert.ok(!existsSync(at(F)) && !existsSync(legacy));
  // A named save from before a take had its own file: the one file, if it says it is a named save's, is its manifest; any other is no vouch and the save is let through as before.
  write(legacy, "save box-1 named");
  assert.equal(run(wholeCheckShell(true, S)).status, 0);
  assert.ok(existsSync(legacy), "kept: it is this disk's");
  write(legacy, "save box-1 fork");
  assert.equal(run(wholeCheckShell(true, S)).status, 0, "let through: no manifest of its own");
  assert.ok(!existsSync(legacy), "a fork's manifest in a named save's copy is another take's");

  // (v) A capture's copy: a save's and a fork's manifests are removed, and are never the capture's.
  write(S, "save box-1 automatic");
  write(F, "save box-1 fork");
  const crash = run(captureCheckShell("app", "box-1"));
  assert.match(signals(crash)[0]!, /^disk crash-image it holds no manifest of a save$/);
  assert.ok(!existsSync(at(S)) && !existsSync(at(F)));
  // The capture's own manifest is named by the sandbox it is of (as src/teardown.ts names it); a resume keeps and
  // checks its own and removes a save's, a fork's and another sandbox's capture's.
  const { teardownWholeShell } = await import("../src/sandbox.ts");
  const { captureManifestFile } = await import("../src/teardown.ts");
  const [C, other] = [manifestFile("capture", "3fc0ccca-a091-44f0-8a36-cc021bfc618b"), manifestFile("capture", "box-0")];
  assert.equal(C, `${WHOLE_FILE}.capture.3fc0ccc`.concat("aa09144f08a36cc021bfc618b"));
  assert.equal(captureManifestFile("/work/app", "3fc0ccca-a091-44f0-8a36-cc021bfc618b"), C, "the teardown step and the resume agree on the name");
  assert.ok(teardownWholeShell("app", "3fc0ccca-a091-44f0-8a36-cc021bfc618b").startsWith(`M=${C}\n`));
  const trees = vouchedFor("app", "capture").trees.map(tree => tree.replace("/opt/rlocal", tool).replace("/work/app", work));
  const writeCapture = (file: string, first: string) => {
    spawnSync("sleep", ["1.1"]);
    writeFileSync(`${at(file)}.at`, "");
    const body = [first, ...trees.map(tree => `tree 0 ${tree}`)].map(line => `${line}\n`).join("");
    writeFileSync(at(file), `${body}end ${sha(body)}\n`);
  };
  const resume = captureCheckShell("app", "3fc0ccca-a091-44f0-8a36-cc021bfc618b");
  write(S, "save 3fc0ccca-a091-44f0-8a36-cc021bfc618b named");
  write(F, "save 3fc0ccca-a091-44f0-8a36-cc021bfc618b fork");
  writeCapture(other, "save box-0 capture");
  writeCapture(C, "save 3fc0ccca-a091-44f0-8a36-cc021bfc618b capture");
  const whole = run(resume);
  assert.deepEqual(signals(whole), [`disk whole trees=${trees.length} hashes=0`], whole.stderr);
  assert.ok(there(C), "its own is kept");
  assert.ok(!existsSync(at(S)) && !existsSync(at(F)) && !existsSync(at(other)) && !existsSync(`${at(other)}.at`), "every other take's is removed");
  // Only another sandbox's capture on the disk: not this capture's, a crash image, and it is removed.
  rmSync(at(C));
  writeCapture(other, "save box-0 capture");
  assert.match(signals(run(resume))[0]!, /^disk crash-image it holds no manifest of a save$/);
  assert.ok(!existsSync(at(other)));
  // A capture made before a take had its own file left the one file: read as before, and only if it says it is this capture's.
  writeCapture(legacy, "save 3fc0ccca-a091-44f0-8a36-cc021bfc618b capture");
  assert.deepEqual(signals(run(resume)), [`disk whole trees=${trees.length} hashes=0`]);
  assert.ok(existsSync(legacy));
  writeCapture(legacy, "save 3fc0ccca-a091-44f0-8a36-cc021bfc618b fork");
  assert.match(signals(run(resume))[0]!, /^disk crash-image its manifest is not this capture's: its first line is 'save 3fc0ccca-a091-44f0-8a36-cc021bfc618b fork'/);

  // (vi) The fork's refusal says which it is.
  assert.equal(baseNotVouchedSaid("/opt/rlocal/x was written after the disk was synced for the save"), "the base was written to while its disk was copied (/opt/rlocal/x was written after the disk was synced for the save)");
  assert.match(baseNotVouchedSaid("the manifest of this take is not on the disk (template-whole.fork.abc123)"), /^the base's disk could not be vouched for after it was copied: .*Nothing says the base was written to; nothing says it was not$/);
  rmSync(root, { recursive: true, force: true });
});

test("holds-and-seals-apart: a sealing take sends its own token to /seal and /unseal; a holder told `lapsed` is never vouched; `stillSealed` is another take's, not a failure", async () => {
  const { underSeal, sealEnded, baseNotVouchedSaid } = await import("../src/sandbox.ts");
  const channel = (answers: Record<string, { status: number; reply: Record<string, unknown> }>) => {
    const asked: Array<{ route: string; body: Record<string, unknown> }> = [];
    return { asked, request: async <R>(route: string, body: Record<string, unknown>) => (asked.push({ route, body }), answers[route] as { status: number; reply: R }) };
  };
  // The token goes with both; a take that names none asks as before (the old shared seal).
  const fine = channel({ "/seal": { status: 200, reply: { ok: true, joined: true } }, "/unseal": { status: 200, reply: { ok: true } } });
  const done = await underSeal(fine, async () => "taken", { token: "abc123", by: "named save" });
  assert.deepEqual(fine.asked.map(each => [each.route, each.body.token, each.body.by]), [["/seal", "abc123", "named save"], ["/unseal", "abc123", undefined]]);
  assert.equal(done.unsealed, true);
  assert.equal(done.lapsed, undefined);
  const bare = channel({ "/seal": { status: 200, reply: { ok: true } }, "/unseal": { status: 200, reply: { ok: true } } });
  await underSeal(bare, async () => 1);
  assert.deepEqual(bare.asked.map(each => "token" in each.body), [false, false]);
  // Lapsed: the take ran to its end and its after-check may have passed; it is still not vouched.
  const lapsed = channel({ "/seal": { status: 200, reply: { ok: true } }, "/unseal": { status: 200, reply: { ok: false, lapsed: true, reason: "this holder's time ran out at 2026-12-06T15:30:00.000Z and it was released then" } } });
  const ran = await underSeal(lapsed, async () => "taken, and its check passed", { token: "abc123", by: "named save" });
  assert.equal(ran.unsealed, false);
  assert.match(ran.lapsed!, /^the seal this take held ran out before the take ended, so the base may have been opened under the copy \(the daemon: this holder's time ran out at 2026-12-06T15:30/);
  // The rule itself.
  assert.deepEqual(sealEnded({ status: 200, reply: { ok: true } }), { ok: true, stillSealed: false });
  assert.deepEqual(sealEnded({ status: 200, reply: { ok: true, stillSealed: true } }), { ok: true, stillSealed: true });
  assert.equal(sealEnded({ status: 200, reply: { ok: false, reason: "the workspace is open, not sealed" } }).lapsed, undefined, "a refusal that is not a lapse is not called one");
  assert.equal(sealEnded({ status: 200, reply: { ok: false, reason: "the workspace is open, not sealed" } }).ok, false);
  assert.equal(sealEnded(undefined).ok, false);
  assert.ok(sealEnded({ status: 200, reply: { ok: true, lapsed: true } }).lapsed, "lapsed wins over ok");
  // A fork's copies: the after-check's answer first, else the lapse; either destroys them, in its own words.
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.match(source, /vouch\(moved \?\? ended\.lapsed\);/);
  assert.ok(source.indexOf('"/unseal", { token: sealHolder.token }, { timeoutMs: 20 * 60_000 }).catch(() => undefined);\n        const ended') < source.indexOf("vouch(moved ?? ended.lapsed);"), "the copies are vouched only after this take's hold has ended");
  assert.match(source, /"\/seal", \{ \.\.\.sealAsked\(\), \.\.\.sealHolder, take: takeAsked \}/);
  // The holder's time is said with the token: a seal is held by token and clock, never by the stream that asked it.
  assert.ok(source.includes('const sealHolder = { token: takeToken, by: "fork", forSec: FORK_SEAL_FOR_S };'));
  assert.ok(source.includes("export const FORK_SEAL_FOR_S = 600;"));
  assert.match(baseNotVouchedSaid(sealEnded({ status: 200, reply: { ok: false, lapsed: true, reason: "ran out" } }).lapsed!), /^the base's disk is not vouched for: the seal this take held ran out before the take ended/);
  // A named save under the seal has its name only after its own /unseal answered not lapsed; lapsed, it goes by its
  // unchecked name and the name is never touched, so an earlier save of that name stands (named-save-never-neither).
  const { nameAfterSeal, autoNotWholeSaid } = await import("../src/sandbox.ts");
  assert.deepEqual(nameAfterSeal({ checkedAs: "unchecked.a7064aa7.mxby0alc" }), { name: "unchecked.a7064aa7.mxby0alc" });
  assert.deepEqual(nameAfterSeal({ checkedAs: "unchecked.a7064aa7.mxby0alc", lapsed: "the seal this take held ran out" }), { remove: "unchecked.a7064aa7.mxby0alc" });
  assert.deepEqual(nameAfterSeal({ lapsed: "the seal this take held ran out" }), {}, "nothing passed its check: nothing to name or remove");
  const save = source.slice(source.indexOf("const takeHeld = async"), source.indexOf("} else if (await takeCopy()) return 0;"));
  const order = ["if (sealedSave) {\n        checkedAs = taken.name;\n        break;", "const sealed = await underSeal(", "const naming = nameAfterSeal({ checkedAs,", "deleteTemplate(saved.environment!, naming.remove)", "if (naming.name) await giveName(naming.name);"].map(text => save.indexOf(text));
  assert.ok(order.every(at => at > 0) && order.every((at, index) => index === 0 || at > order[index - 1]!), String(order));
  assert.doesNotMatch(save.slice(save.indexOf("const naming = nameAfterSeal")), /deleteTemplate\(saved\.environment!, name\)/, "a lapsed take never deletes under the name");
  // The rename itself, with an earlier save of the name: aside, name, delete; and a lapsed take calls none of it.
  const { nameChecked } = await import("../src/sandbox.ts");
  const held = new Set(["mine", "unchecked.box.x"]);
  const calls: string[] = [];
  const ops = { exists: async (wanted: string) => held.has(wanted), rename: async (from: string, to: string) => (calls.push(`rename ${from} -> ${to}`), held.delete(from), held.add(to), { name: to, createdAt: "2026-12-06T15:00:00Z", volumeMountPaths: [] }), remove: async (gone: string) => (calls.push(`remove ${gone}`), held.delete(gone)) };
  const ranOut = nameAfterSeal({ checkedAs: "unchecked.box.x", lapsed: "ran out" });
  if (ranOut.name) await nameChecked(ops, ranOut.name, "mine");
  if (ranOut.remove) await ops.remove(ranOut.remove);
  assert.deepEqual(calls, ["remove unchecked.box.x"]);
  assert.deepEqual([...held], ["mine"], "the earlier save of the name is as it was");
  // An old automatic template's refusal says why.
  assert.match(autoNotWholeSaid("auto-app-1-2", "the manifest of this take is not on the disk (template-whole.save.abc)"), /cannot be vouched for: its disk holds no manifest of its own save \(it was saved by an rlocal from before each save had its own manifest, or the manifest is gone\); it is deleted, this bring-up starts from nothing, and a new one is saved after it/);
  assert.match(autoNotWholeSaid("auto-app-1-2", "/opt/rlocal/x is not what was saved"), /is not whole \(\/opt\/rlocal\/x is not what was saved\); it is deleted/);
});

test("a resume brings back what was last applied in the sandbox, by its own state: saved as the api slice, applied as the whole project, resumed as the whole project; the save's record only when the disk says nothing was applied", async () => {
  const { resumeUpArgs, sliceArgs, withoutSlice, appliedThereOf, appliedThereShell } = await import("../src/sandbox.ts");
  // The save's record, written when the sandbox ran the api slice.
  const record = ["--only", "api", "--truth", "environment", "--public-domain", "api=api.example.test"];
  // Applied since as the whole project: the state holds no slice.
  assert.deepEqual(resumeUpArgs(record, { applied: true }), ["--truth", "environment", "--public-domain", "api=api.example.test"], "resumed as the whole project: no slice named, the record's other arguments kept");
  // Applied since as another slice.
  assert.deepEqual(resumeUpArgs(record, { applied: true, slice: { only: ["web", "worker"], without: ["cron"], attach: ["search"], images: { web: "ghcr.io/x/web:1" }, tree: ["web"] } }), ["--truth", "environment", "--public-domain", "api=api.example.test", "--only", "web,worker", "--without", "cron", "--attach-private-network", "search", "--image", "web=ghcr.io/x/web:1", "--tree", "web"]);
  // The same slice as the record's: the same arguments.
  assert.deepEqual(resumeUpArgs(["--only", "api"], { applied: true, slice: { only: ["api"] } }), ["--only", "api"]);
  // Nothing applied there (no state on the disk): the record as it is; neither: nothing.
  assert.deepEqual(resumeUpArgs(record, undefined), record);
  assert.equal(resumeUpArgs(undefined, undefined), undefined);
  // A sandbox that was never saved has no record: its state alone says the slice.
  assert.deepEqual(resumeUpArgs(undefined, { applied: true, slice: { only: ["api"] } }), ["--only", "api"]);
  // A directory given with --tree is kept for a name still in the slice, and dropped with its name.
  assert.deepEqual(resumeUpArgs(["--tree", "api=apps/api,web=apps/web"], { applied: true, slice: { tree: ["api"] } }), ["--tree", "api=apps/api"]);
  // Every way a slice is named is taken out of the record, the mounts too (they are the new sandbox's own forks).
  assert.deepEqual(withoutSlice(["--only=api", "--without", "x", "--all", "--mount", "db=/data/db", "--mount=a=/b", "--image=web=i", "--attach-private-network", "s", "--tree", "api", "--no-watch", "--start-timeout", "90"]), ["--no-watch", "--start-timeout", "90"]);
  assert.deepEqual(sliceArgs(undefined), []);
  assert.deepEqual(sliceArgs({ mounts: { db: "/data/db" } }), [], "mounts are not a slice's to carry");

  // The read, run on this machine against a state file as src/state.ts writes it: only whether anything was applied and the slice leave the sandbox.
  const root = mkdtempSync(join(tmpdir(), "rlocal-applied-"));
  try {
    const state = join(root, "state.json");
    const read = () => appliedThereOf(spawnSync("sh", ["-c", appliedThereShell("app").replaceAll("/work/app/.railway/local/state.json", state)], { encoding: "utf8" }).stdout);
    assert.equal(read(), undefined, "no state: nothing was applied there");
    writeFileSync(state, JSON.stringify({ secrets: { DB_PASSWORD: "never-leaves" }, ports: {}, applied: { api: {}, web: {}, db: {} } }, null, 2));
    assert.deepEqual(read(), { applied: true }, "applied as the whole project");
    const whole = spawnSync("sh", ["-c", appliedThereShell("app").replaceAll("/work/app/.railway/local/state.json", state)], { encoding: "utf8" });
    assert.doesNotMatch(whole.stdout + whole.stderr, /never-leaves|DB_PASSWORD/, "the state's secrets are not printed");
    writeFileSync(state, JSON.stringify({ secrets: {}, ports: {}, applied: { api: {} }, slice: { only: ["api"], mounts: { db: "/data/db" } } }));
    assert.deepEqual(read(), { applied: true, slice: { only: ["api"] } });
    writeFileSync(state, JSON.stringify({ secrets: {}, ports: {}, slice: { only: ["api"] } }));
    assert.equal(read(), undefined, "a slice with nothing applied is not what was last applied");
    writeFileSync(state, "{ cut short");
    assert.equal(read(), undefined);
    // Saved as api, applied as whole, resumed as whole: end to end through the read.
    writeFileSync(state, JSON.stringify({ secrets: {}, ports: {}, applied: { api: {}, web: {}, worker: {}, db: {} } }));
    assert.deepEqual(resumeUpArgs(["--only", "api"], read()), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  // In the bring-up: only a resume asks the disk, and only when no slice was named.
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.ok(source.includes('const there = fromCapture && rlocalArgs.every(arg => arg === "--no-watch") ? readAppliedThere(cwd, box, loaded.plan.slug) : undefined;'));
  assert.ok(source.includes("const carried = fromCapture ? resumeUpArgs(restored?.upArgs, appliedThere) : restored?.upArgs;"));
});

test("take-steps-in-the-daemon: a sealing take's manifest is asked for with /seal and its after-check is /take-check; the shell runs through an exec only when the daemon says it cannot, or cannot be asked", async () => {
  const { underSeal, takeSaid, takeAfter, sealParts, takeNotWritten, wholeWriteShell, vouchedFor, manifestFile, TAKE_NOT_DAEMONS, TAKE_STILL_S } = await import("../src/sandbox.ts");
  const channel = (answers: Record<string, { status: number; reply: Record<string, unknown> } | Error>) => {
    const asked: Array<{ route: string; body: Record<string, unknown> }> = [];
    return {
      asked,
      request: async <R>(route: string, body: Record<string, unknown>) => {
        asked.push({ route, body });
        const answer = answers[route];
        if (answer instanceof Error) throw answer;
        return answer as { status: number; reply: R };
      },
    };
  };
  // The take goes with /seal; what the daemon said of its manifest is handed to the take.
  const take = { kind: "named" as const, token: "0123456789ab", stores: ["/data/db"] };
  const written = { ok: true, file: "/work/.rlocal/template-whole.save.0123456789ab", firstLine: "save sbx named", totalMs: 640, stillMs: 210, wholeMs: 430, stillLookS: 0.2 };
  const parts = { freeze: { list: 30, pauseApps: 120, durable: 900, pauseStores: 50 }, take: { stillMs: 210, wholeMs: 430, totalMs: 640 } };
  const fine = channel({ "/seal": { status: 200, reply: { ok: true, take: written, parts } }, "/unseal": { status: 200, reply: { ok: true } } });
  let handed: unknown;
  await underSeal(fine, async sealed => void (handed = sealed), { token: "holder1", by: "named save", take });
  assert.deepEqual(fine.asked[0], { route: "/seal", body: { token: "holder1", by: "named save", take } });
  assert.deepEqual(handed, { take: written, parts });
  // A take that names none asks as before.
  const bare = channel({ "/seal": { status: 200, reply: { ok: true } }, "/unseal": { status: 200, reply: { ok: true } } });
  await underSeal(bare, async sealed => assert.deepEqual(sealed, {}), { token: "holder1" });
  assert.equal("take" in bare.asked[0]!.body, false);
  // A take that fails under the seal still lifts its own hold.
  const failing = channel({ "/seal": { status: 200, reply: { ok: true, take: { ok: false, file: "", reason: "exit 1 (mv: no space)", totalMs: 3, stillLookS: 0.2 } } }, "/unseal": { status: 200, reply: { ok: true } } });
  await assert.rejects(underSeal(failing, async sealed => { throw new Error(takeNotWritten((takeSaid(sealed) as { reason: string }).reason)); }, { token: "holder1", take }), /could not be written under its seal \(exit 1 \(mv: no space\)\)/);
  assert.deepEqual(failing.asked.map(each => [each.route, each.body.token]), [["/seal", "holder1"], ["/unseal", "holder1"]]);

  // What the answer says of the manifest.
  assert.deepEqual(takeSaid({ take: written }), { how: "written", wholeMs: 430, stillMs: 210, totalMs: 640, stillLookS: 0.2 });
  assert.deepEqual(takeSaid({ take: { ok: false, file: "", reason: TAKE_NOT_DAEMONS, totalMs: 0, stillLookS: 1 } }), { how: "shell" }, "the daemon says it cannot: the shell, as before");
  assert.equal(TAKE_NOT_DAEMONS, "this daemon cannot write a take's manifest: run the shell as before");
  assert.deepEqual(takeSaid({}), { how: "shell" }, "an older daemon says nothing of the take: the shell, as before");
  assert.deepEqual(takeSaid(undefined), { how: "shell" });
  assert.deepEqual(takeSaid({ take: { ok: false, file: "/m", reason: "the disk was still being written (/work/app/x)", totalMs: 120000, stillLookS: 0.2 } }), { how: "failed", reason: "the disk was still being written (/work/app/x)" }, "tried and failed: never the shell again, never a copy");
  assert.deepEqual(takeSaid({ take: { ok: false } }), { how: "failed", reason: "the daemon did not say why" });
  assert.equal(takeNotWritten("the disk was still being written (/work/app/x)"), "it was still being written to under its seal (/work/app/x)");
  assert.equal(takeNotWritten("not finished in its time"), "the manifest of this take could not be written under its seal (not finished in its time)");
  // The seal's parts, for the split: the freeze without its durable step, the durable step, the look, the writing.
  assert.deepEqual(sealParts({ parts }), { freezeMs: 200, durableMs: 900, stillMs: 210, wholeMs: 430 });
  assert.deepEqual(sealParts({ parts: { take: { stillMs: 1002, wholeMs: 400, totalMs: 1402 } } }), { stillMs: 1002, wholeMs: 400 }, "a take that joined a seal: no freeze of its own");
  assert.equal(sealParts({}), undefined);

  // The after-check: the daemon's verdict in the shell's words; the exec only when the daemon could not be asked.
  let execs = 0;
  const byExec = async (): Promise<string | undefined> => ((execs += 1), "by the exec");
  const ok = channel({ "/take-check": { status: 200, reply: { ok: true, said: "whole=ok", ms: 180 } } });
  const passed = await takeAfter(ok, { kind: "fork", token: "tok", stores: ["/data/db"] }, byExec);
  assert.deepEqual([passed.moved, passed.how, execs], [undefined, "daemon", 0]);
  assert.deepEqual(ok.asked, [{ route: "/take-check", body: { kind: "fork", token: "tok", stores: ["/data/db"] } }]);
  const moved = await takeAfter(channel({ "/take-check": { status: 200, reply: { ok: false, said: "whole=/work/app/x is newer than the save", why: "/work/app/x is newer than the save", ms: 200 } } }), take, byExec);
  assert.deepEqual([moved.moved, moved.how, execs], ["/work/app/x is newer than the save", "daemon", 0], "a refusal is the daemon's answer, not a reason to ask again by exec");
  const odd = await takeAfter(channel({ "/take-check": { status: 200, reply: { ok: true, said: "whole=something else" } } }), take, byExec);
  assert.equal(odd.moved, "something else", "ok without the shell's own whole=ok is not a vouch");
  for (const [answer, why] of [
    [{ status: 200, reply: { ok: false, error: "this daemon cannot check a take: run the shell as before" } }, /cannot check a take/],
    [{ status: 404, reply: {} }, /answered 404/],
    [new Error("the connection closed\nstack"), /^the connection closed$/],
  ] as Array<[{ status: number; reply: Record<string, unknown> } | Error, RegExp]>) {
    const before = execs;
    const fell = await takeAfter(channel({ "/take-check": answer }), take, byExec);
    assert.deepEqual([fell.moved, fell.how, execs - before], ["by the exec", "exec", 1]);
    assert.match(fell.fellBack!, why);
  }

  // The look for a still disk is a parameter of the shell, `stillS` (one second when not given, so a daemon that
  // patches the text still finds it); a sealing take's own exec, when it must run, looks for TAKE_STILL_S.
  const vouched = vouchedFor("app", "fork", ["/data/db"]);
  assert.equal(TAKE_STILL_S, 0.2);
  assert.equal(wholeWriteShell("sbx", "fork", vouched).split("sleep 1; moved=").length, 2);
  assert.equal(wholeWriteShell("sbx", "fork", vouched, 120, manifestFile("fork", "tok"), TAKE_STILL_S), wholeWriteShell("sbx", "fork", vouched, 120, manifestFile("fork", "tok")).replace("sleep 1; moved=", "sleep 0.2; moved="), "only the look differs: the mark, the syncs, the manifest and the after-check are the same");
  for (const bad of [0, -1, Number.NaN, 0.01, 600]) assert.equal(wholeWriteShell("sbx", "fork", vouched, 120, manifestFile("fork", "tok"), bad).split("sleep 1; moved=").length, 2, `a look of ${bad} s is one second`);
  // The mark is touched before the look and becomes the manifest's `.at`: what the after-check compares against.
  const shell = wholeWriteShell("sbx", "fork", vouched, 120, manifestFile("fork", "tok"), TAKE_STILL_S);
  assert.ok(shell.indexOf('touch "$M.mark"; sleep 0.2') > 0 && shell.indexOf('touch "$M.mark"; sleep 0.2') < shell.indexOf('mv "$M.mark" "$M.at"'));

  // In the client: the fork and the sealed save take the daemon's answer first; an exec of the manifest shell is
  // only behind `takeSaid(...)` not having said `written`, and both after-checks go through `takeAfter`.
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  const fork = source.slice(source.indexOf("async function sandboxForkHeld"), source.indexOf("export async function underSeal"));
  assert.ok(fork.includes('const takeAsked: TakeAsked = { kind: "fork", token: takeToken, stores: vouched.stores };'), "the token is the one the manifest's file is named by");
  assert.ok(fork.includes('const forkManifest = manifestFile("fork", takeToken);'));
  assert.ok(fork.indexOf("const byDaemon = takeSaid(sealedSaid);") > 0 && fork.indexOf("const byDaemon = takeSaid(sealedSaid);") < fork.indexOf('wholeWriteShell(source.id, "fork", vouched, 120, forkManifest, TAKE_STILL_S)'));
  assert.equal(fork.split('wholeWriteShell(source.id, "fork"').length, 2, "one place runs the shell: the fallback");
  assert.ok(fork.includes("await takeAfter(connectionTo(targetOf(source, slug)), takeAsked, async () => {"));
  assert.equal(fork.split("wholeAfterShell(slug, vouched, forkManifest)").length, 2, "the base's after-check by exec is only takeAfter's fallback");
  assert.doesNotMatch(fork, /released = baseNow\("copied"\)\s*\.then/, "the instrument's exec is not waited for before the after-check");
  const save = source.slice(source.indexOf("async function sandboxSaveHeld"));
  assert.ok(save.includes('take: { kind: "named", token: saveToken(name), stores: vouched.stores } })'), "the save's take is named by the token its manifest's file is named by");
  assert.ok(save.includes('const byDaemon = sealedSave ? takeSaid(sealed) : ({ how: "shell" } as const);'), "an automatic save takes no seal: its shell runs as before");
  assert.ok(save.includes('sealedSave ? await takeAfter(connectionTo(targetOf(box, loaded.plan.slug)), { kind: "named", token: saveToken(name), stores: vouched.stores }, afterByExec)'));
  assert.ok(save.includes('sealedSave ? TAKE_STILL_S : 1)'), "an unsealed save looks for a second, as before");
  // A sealed save's record and its precheck start no `sandbox exec` process either; the process only when the other way failed.
  assert.ok(save.includes("sealedSave ? await uploadFile(targetOf(box, loaded.plan.slug), TEMPLATE_FILE, recordBytes).then(() => ({ status: 0, output: \"\" }), () => ((recordBy = \"exec\"), recordByExec())) : await recordByExec();"));
  // Both ways are given the same bytes and the same path, and the mark says which way went and what was sent.
  assert.ok(save.includes("execIn(cwd, box, `cat > ${TEMPLATE_FILE}.tmp && mv ${TEMPLATE_FILE}.tmp ${TEMPLATE_FILE} || exit 1\\n${sealedSave ? \"sync\" : HOLD_SHELL}`, { input: recordBytes, timeoutMs: 120_000 })"));
  assert.ok(save.includes('mark("save:record-written", { box: box.id, by: recordBy, path: TEMPLATE_FILE, bytes: recordBytes.length, sha256: createHash("sha256").update(recordBytes).digest("hex") });'));
  assert.ok(save.includes("await execOnce(targetOf(box, loaded.plan.slug), precheck, { timeoutSec: 240 }).catch(() => execIn(cwd, box, precheck, { timeoutMs: 240_000 }));"));
});

test("sweep facts: with the daemon's parts the seal is split into its own rows of ours (seal, freeze, durable, the look, the manifest), each with the daemon's own length; without them the rows are as before", () => {
  const t = (seconds: number) => 1_000_000 + seconds * 1000;
  const marks = [
    { phase: "cli:start", ts: t(0) },
    { phase: "stream:open", ts: t(2) },
    { phase: "seal:parts", ts: t(6), box: "base", freezeMs: 300, durableMs: 900, stillMs: 200, wholeMs: 600 },
    { phase: "copy:sealed", ts: t(6), box: "base" },
    { phase: "fork:whole", ts: t(6), box: "base", by: "daemon" },
    { phase: "fork:request", ts: t(6), label: "a" },
    { phase: "fork:answered", ts: t(19), label: "a", box: "box-a" },
    { phase: "fork:running", ts: t(26), label: "a", box: "box-a" },
    { phase: "bringup:start", ts: t(26.3), box: "box-a" },
    { phase: "fork:up-end", ts: t(70), label: "a", box: "box-a" },
    { phase: "cli:exit", ts: t(71) },
  ];
  const split = forkSplit(marks, () => undefined)!;
  const rows = split.steps.slice(1, 6).map(step => [step.step.split(":")[0], step.owner, Math.round((step.end - step.start) * 10) / 10]);
  assert.deepEqual(rows, [["seal", "ours", 2], ["freeze", "ours", 0.3], ["durable", "ours", 0.9], ["manifest", "ours", 0.2], ["manifest", "ours", 0.6]]);
  assert.equal(split.steps[5]!.end, 6, "the rows end where the seal answered");
  assert.ok(!split.steps.some(step => step.step.includes("one exec: this daemon could not write it")), "the daemon wrote it: no exec row");
  assert.equal(split.ours + split.platform + split.workload, 71);
  // A daemon that could not write it: the client's exec is its own row after the seal's.
  const fellBack = forkSplit(marks.map(mark => (mark.phase === "fork:whole" ? { ...mark, ts: t(11) } : mark.phase === "fork:request" ? { ...mark, ts: t(11) } : mark)), () => undefined)!;
  assert.deepEqual([fellBack.steps[6]!.step, fellBack.steps[6]!.start, fellBack.steps[6]!.end], ["the base's manifest by the client's shell (one exec: this daemon could not write it)", 6, 11]);
  // Parts longer than the stretch they are in invent no negative step.
  const long = forkSplit(marks.map(mark => (mark.phase === "seal:parts" ? { ...mark, durableMs: 9000 } : mark)), () => undefined)!;
  assert.ok(long.steps.every(step => step.end >= step.start));
  assert.equal(long.ours + long.platform + long.workload, 71);
  // No parts: the two rows of before.
  const old = forkSplit(marks.filter(mark => mark.phase !== "seal:parts"), () => undefined)!;
  assert.ok(old.steps[1]!.step.startsWith("the daemon seals the base"));
  // The relay's own mark of when its process began (exec-start-is-the-platforms): from the stream's opening to
  // that is the platform's row, and ours is shorter by it; every second is still in one step.
  const withRelay = forkSplit([...marks, { phase: "stream:relay", ts: t(6), route: "/seal", startedAt: t(3.5), relayAt: t(3.7), lineAt: t(3.7) }], () => undefined)!;
  const started = withRelay.steps.find(step => step.step.startsWith("platform: starting our process"))!;
  assert.deepEqual([started.owner, started.start, started.end], ["platform", 2, 3.5]);
  assert.equal(Math.round((split.ours - withRelay.ours) * 10) / 10, 1.5);
  assert.equal(Math.round((withRelay.platform - split.platform) * 10) / 10, 1.5);
  assert.equal(withRelay.ours + withRelay.platform + withRelay.workload, 71);
  assert.equal(withRelay.steps[2]!.step.split(":")[0], "seal");
  assert.equal(Math.round((withRelay.steps[2]!.end - withRelay.steps[2]!.start) * 10) / 10, 0.5, "what is left of the seal's first row is ours");
  // A relay mark of a fork's stream, or one after the seal answered, is not the base's start.
  assert.ok(!forkSplit([...marks, { phase: "stream:relay", ts: t(40), route: "/state", startedAt: t(30) }], () => undefined)!.steps.some(step => step.step.startsWith("platform: starting our process")));
});

test("sweep facts: a fork run's time is split into ours, the platform's and the workload's on the path of the fork that ended last; every second is in one step, and a missing mark invents nothing", () => {
  const t = (seconds: number) => 1_000_000 + seconds * 1000;
  const marks = [
    { phase: "cli:start", ts: t(0) },
    { phase: "stream:open", ts: t(2) },
    { phase: "copy:sealed", ts: t(7), box: "base" },
    { phase: "fork:whole", ts: t(17), box: "base" },
    { phase: "fork:request", ts: t(17), label: "a" },
    { phase: "fork:request", ts: t(17), label: "b" },
    { phase: "fork:answered", ts: t(29), label: "a", box: "box-a" },
    { phase: "fork:answered", ts: t(30), label: "b", box: "box-b" },
    { phase: "fork:running", ts: t(36), label: "a", box: "box-a" },
    { phase: "fork:running", ts: t(37), label: "b", box: "box-b" },
    { phase: "bringup:start", ts: t(40), box: "box-a" },
    { phase: "bringup:start", ts: t(40), box: "box-b" },
    { phase: "vm:reachable", ts: t(46), box: "box-b" },
    { phase: "disk:checked", ts: t(50), box: "box-b" },
    { phase: "boot:state", ts: t(62), box: "box-b" },
    { phase: "copy:ready", ts: t(66), box: "box-b" },
    { phase: "fork:up-end", ts: t(85), label: "a", box: "box-a" },
    { phase: "fork:up-end", ts: t(90), label: "b", box: "box-b" },
    { phase: "cli:exit", ts: t(91) },
  ];
  // The fork's own clock is another machine's: only differences are used. Its up ran 22 s, 20 of them in its waves.
  const inside = (base: number) => [["up:start", 0], ["up:wave-start", 1], ["up:wave-end", 11], ["up:wave-start", 11], ["up:wave-end", 21], ["up:exit", 22]].map(([phase, at]) => JSON.stringify({ phase, ts: base + Number(at) * 1000 })).join("\n");
  const split = forkSplit(marks, label => (label === "b" ? `noise\n${inside(5_000_000)}\n` : undefined))!;
  assert.equal(split.last, "b", "the path is the last fork's");
  assert.equal(split.total, 91);
  assert.equal(split.ours + split.platform + split.workload, 91, "every second is in exactly one step");
  assert.deepEqual([split.ours, split.platform, split.workload], [2 + 5 + 10 + 3 + 4 + 4 + 3 + 1 + 1, 13 + 7 + 6 + 12, 20]);
  assert.deepEqual(split.steps.map(step => [step.owner, step.start, step.end]).slice(3, 6), [["platform", 17, 30], ["platform", 30, 37], ["ours", 37, 40]]);
  assert.ok(!split.steps.some(step => step.step.startsWith("in the chain")), "together: no step for a first fork");
  assert.match(split.text, /^ours 33 s, platform 38 s, workload 20 s of 91 s \(the path of fork b, whose bring-up ended last, at 90\.0 s/);
  assert.match(splitTable(split.steps), /\| the platform copies the disk: copy asked to answered \| platform \| 17\.0 \| 30\.0 \| 13\.0 \|/);
  // Without the fork's own marks its up is not split: all of it is said as ours' last step before the exit, none as workload.
  const unsplit = forkSplit(marks, () => undefined)!;
  assert.equal(unsplit.workload, 0);
  assert.equal(unsplit.ours + unsplit.platform, 91);
  // A mark that is missing joins its stretch to the next step that is there.
  const noReach = forkSplit(marks.filter(mark => mark.phase !== "vm:reachable"), () => undefined)!;
  assert.equal(noReach.ours + noReach.platform, 91);
  assert.deepEqual(noReach.steps.find(step => step.step.startsWith("the fork's own disk check"))!.start, 40);
  // The chain: the last fork is asked for only after the first one runs, and that wait is the platform's.
  const chain = forkSplit(marks.map(mark => (mark.phase === "fork:request" && mark.label === "b" ? { ...mark, ts: t(25) } : mark)), () => undefined)!;
  assert.deepEqual(chain.steps.find(step => step.step.startsWith("in the chain"))!, { step: "in the chain only: the first fork is copied and runs before this one is asked for", owner: "platform", start: 17, end: 25 });
  assert.equal(forkSplit([{ phase: "cli:start", ts: t(0) }], () => undefined), undefined, "no fork ended: no split");
});

test("ready failed: a step the daemon marks damaged says the disk cannot be used and what to do instead; any other reads as before", async () => {
  const { readyFailedSaid } = await import("../src/sandbox.ts");
  const plain = readyFailedSaid({ n: 1, what: "remove workload containers without starting them", reason: "Error response from daemon: no such container" });
  assert.equal(plain, "the ready procedure failed at step 1 (remove workload containers without starting them): Error response from daemon: no such container");
  const reason = 'this disk\'s filesystem is damaged (the kernel says "structure needs cleaning" of the engine\'s own directory): Error response from daemon: cannot remove container "558a6a729ced": unable to remove filesystem: unlinkat /var/lib/docker/containers/558a/.tmp-config.v2.json3550370826: structure needs cleaning';
  const damaged = readyFailedSaid({ n: 1, what: "remove workload containers without starting them", reason, damaged: true });
  // The daemon's reason whole, then the remedy: another disk, not another try.
  assert.ok(damaged.startsWith(`the ready procedure failed at step 1 (remove workload containers without starting them): ${reason}\n`));
  assert.match(damaged, /another try on it will not help\. Destroy this sandbox and start without the capture, from the branch it exported/);
  assert.match(damaged, /not Docker's own directory/);
  assert.equal(readyFailedSaid(undefined), "the ready procedure failed at step undefined (undefined): no reason given");
  const source = (await import("node:fs")).readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.ok(source.includes('if (answer.reply.step?.damaged) mark("copy:disk-damaged", { box: id, step: answer.reply.step.n });'));
  // The resume's vouching sentence names Docker's own directory among what no manifest covers.
  assert.ok(source.includes("Docker's own directory (its containers' state and the engine's own files), which no manifest covers; and the data stores, which recover by themselves"));
});

test("sweep facts: a copy's harm mark is damaged on an error count, a word from the walk or the kernel, Docker not answering, or no mark at all", async () => {
  const { fsDamaged } = await import("./harness/sweep-facts.ts");
  const clean = { errors_count: "0", warning_count: "0", walked: 121328, walkErrors: "", ext4Words: "", bootLines: 2, docker: "7 containers listed" };
  assert.equal(fsDamaged(clean), undefined);
  assert.equal(fsDamaged({ ...clean, docker: "0 containers listed" }), undefined);
  assert.equal(fsDamaged(undefined), "the mark could not be read");
  assert.equal(fsDamaged({ ...clean, errors_count: "3" }), "errors_count 3");
  assert.match(fsDamaged({ ...clean, errors_count: "cat: /sys/fs/ext4//errors_count: No such file or directory" })!, /^errors_count cat:/);
  assert.match(fsDamaged({ ...clean, walkErrors: "find: '/var/lib/docker/containers/558a': Structure needs cleaning;" })!, /^the walk: find:/);
  assert.match(fsDamaged({ ...clean, ext4Words: "EXT4-fs error (device vdc): ext4_lookup:1855: inode #12: comm find: deleted inode referenced;" })!, /^the kernel: EXT4-fs error/);
  assert.equal(fsDamaged({ ...clean, docker: "" }), "docker: ");
  // The script is in the repository and prints the fields the rule reads.
  const script = (await import("node:fs")).readFileSync(new URL("./harness/fsmark.sh", import.meta.url), "utf8");
  for (const field of ["errors_count", "warning_count", "walked", "walkErrors", "ext4Words", "bootLines", "docker"]) assert.ok(script.includes(`"${field}"`), field);
});

test("destroy: --box names one fork; naming the base (the word or its id) is refused before anything is touched", async () => {
  const { destroyBoxRefusal } = await import("../src/sandbox.ts");
  const said = "Nothing was destroyed: the base is not a fork. --box names one fork to destroy; `rlocal sandbox destroy` with no --box destroys the base and its forks.";
  assert.equal(destroyBoxRefusal("base", "b194b85b-32c0"), said);
  assert.equal(destroyBoxRefusal("b194b85b-32c0", "b194b85b-32c0"), said);
  assert.equal(destroyBoxRefusal(" base ", "x"), said);
  assert.equal(destroyBoxRefusal("a", "b194b85b-32c0"), undefined);
  assert.equal(destroyBoxRefusal(undefined, "b194b85b-32c0"), undefined);
  assert.equal(destroyBoxRefusal("", ""), undefined);
  const source = (await import("node:fs")).readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  // Refused first: before the keep branch's work, the fork branch, and the branch that takes everything.
  const refusal = source.indexOf("const refused = flags.keep ? undefined : destroyBoxRefusal(flags.box, saved.id);\n  if (refused) throw new Error(refused);");
  assert.ok(refusal > 0 && refusal < source.indexOf("const ids = [saved.id, ...(saved.forks ?? []).map(fork => fork.id)].filter(Boolean);"));
  assert.ok(refusal < source.indexOf('mark("destroy:request", { box: fork.id });'));
  // The fall-through is gone, and nothing tells a person to name the base on a destroy.
  assert.ok(!source.includes('flags.box !== "base" && flags.box !== saved.id'));
  assert.ok(!source.includes("destroy --fork base"));
});

test("target railway has no workspace path: by default every sandbox command aimed there is refused in words, before the project is read, and nothing falls back to the old path", async () => {
  const { noWorkspaceRefusal } = await import("../src/sandbox.ts");
  const said = 'Nothing was done: rlocal makes and reaches no sandbox on Railway\'s production platform (target "railway"). A sandbox holds the workspace, and that exists on Railway\'s development environment only, for now; production is never written. Name it: --target raildev, or RLOCAL_SANDBOX_TARGET=raildev.';
  assert.equal(noWorkspaceRefusal("railway"), said);
  assert.equal(noWorkspaceRefusal("raildev"), undefined);
  // The old path's switch is deleted with the old path: nothing reads RLOCAL_WORKSPACE, so there is nothing to refuse.
  assert.equal(((await import("../src/apply-client.ts")) as Record<string, unknown>).workspaceSwitch, undefined);
  // The command line, for real: an empty directory, so anything past the refusal would fail on "no project" instead.
  const empty = temp("rlocal-no-workspace");
  try {
    const run = (args: string[], env: Record<string, string>) => {
      const { RLOCAL_WORKSPACE: _switch, RLOCAL_SANDBOX_TARGET: _target, ...rest } = process.env;
      return spawnSync(join(REPO, "bin", "rlocal"), ["sandbox", ...args], { cwd: empty, encoding: "utf8", env: { ...rest, NO_COLOR: "1", RLOCAL_INSTANCE: "", ...env } });
    };
    for (const args of [["up"], ["status"], ["fork"], ["save", "x"], ["exec", "status"], ["run", "--", "true"], ["destroy"], ["up", "--target", "railway"]]) {
      // With the variable absent, and with it set as older callers set it: it is read nowhere.
      for (const env of [{}, { RLOCAL_WORKSPACE: "1" }]) {
        const ran = run(args, env);
        assert.notEqual(ran.status, 0, args.join(" "));
        assert.ok(`${ran.stdout}${ran.stderr}`.includes(said), `sandbox ${args.join(" ")}: ${ran.stderr}`);
        assert.doesNotMatch(`${ran.stdout}${ran.stderr}`, /RLOCAL_WORKSPACE/, "the refusal offers no way back to the old path");
      }
    }
    // The variable set to 0 changes nothing: production is refused in the same words, and raildev goes on to read the project.
    assert.ok(`${run(["status"], { RLOCAL_WORKSPACE: "0" }).stderr}`.includes(said));
    assert.match(`${run(["status"], { RLOCAL_WORKSPACE: "0", RLOCAL_SANDBOX_TARGET: "raildev" }).stderr}`, /No \.railway\/railway\.ts found/);
    // Named raildev (by the flag, or by the variable), the refusal is not what is said: the command goes on to read the project.
    for (const [args, env] of [[["status", "--target", "raildev"], {}], [["status"], { RLOCAL_SANDBOX_TARGET: "raildev" }]] as const) {
      const ran = run([...args], { ...env });
      assert.ok(!`${ran.stdout}${ran.stderr}`.includes("Nothing was done: rlocal makes and reaches no sandbox"), ran.stderr);
      assert.match(`${ran.stdout}${ran.stderr}`, /No \.railway\/railway\.ts found/);
    }
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("rlocal up --watch is refused before anything is started: the daemon is the one watcher, and the foreground watcher is deleted (whatever the old switch is set to)", () => {
  const empty = temp("rlocal-no-watch");
  try {
    const run = (args: string[], env: Record<string, string>) => {
      const { RLOCAL_WORKSPACE: _switch, ...rest } = process.env;
      const ran = spawnSync(join(REPO, "bin", "rlocal"), args, { cwd: empty, encoding: "utf8", env: { ...rest, NO_COLOR: "1", RLOCAL_INSTANCE: "", ...env } });
      return { status: ran.status, said: `${ran.stdout}${ran.stderr}` };
    };
    const refusal = "Nothing was started: rlocal up --watch is not a way to run any more. The daemon that rlocal up starts watches the project itself and makes each edit live as it is saved (its dev server reloads it; an image is built only for an edit that changes what the image is made from); a second watcher in this terminal would apply every edit twice. Run rlocal up (rlocal status shows the daemon, rlocal logs -f follows the services).";
    for (const [args, env] of [[["up", "--watch"], {}], [["up", "-w"], {}], [["up", "--watch", "--only", "api"], { RLOCAL_WORKSPACE: "1" }]] as const) {
      const ran = run([...args], { ...env });
      assert.notEqual(ran.status, 0);
      assert.ok(ran.said.includes(refusal), ran.said);
      // Refused first: an empty directory has no project, and that is not what was said.
      assert.doesNotMatch(ran.said, /No \.railway\/railway\.ts found|RLOCAL_WORKSPACE/);
    }
    // The old switch set to 0 changes nothing.
    const old = run(["up", "--watch"], { RLOCAL_WORKSPACE: "0" });
    assert.ok(old.status !== 0 && old.said.includes(refusal), old.said);
    // The help no longer offers it.
    assert.doesNotMatch(run(["--help"], {}).said, /--watch follows in the foreground/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("a start from a checkout that cannot be seeded is refused before anything is created on the platform: the seed check comes before the project is made", async () => {
  const { seedCheckedFirst } = await import("../src/sandbox.ts");
  // A new sandbox on the workspace path: checked. One that exists, a resume by name, or the old path: not.
  assert.equal(seedCheckedFirst({ workspace: true }), true);
  assert.equal(seedCheckedFirst({ workspace: true, sandboxId: "", resume: "  " }), true);
  assert.equal(seedCheckedFirst({ workspace: true, sandboxId: "b194b85b-32c0" }), false);
  assert.equal(seedCheckedFirst({ workspace: true, resume: "launchpad-41c9" }), false);
  assert.equal(seedCheckedFirst({ workspace: false }), false);
  // In sandboxUp: the one call of the check, and it is above the first thing the start creates (the raildev project and
  // its record), the resume's questions to the platform, and the sandbox itself. Nothing asks it a second time, later.
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  const up = source.slice(source.indexOf("async function sandboxUpHeld("));
  const check = up.indexOf("if (seedCheckedFirst({ workspace: true, sandboxId: saved?.id, resume: flags.resume ?? process.env.RLOCAL_RESUME })) seedable(cwd);");
  assert.ok(check > 0, "the check is in sandboxUpHeld");
  for (const later of ["await createProject(", "writeSaved(loaded, saved);", "const resumeName =", "await createSandbox(", "makeSeed(cwd"]) {
    const at = up.indexOf(later);
    assert.ok(at > 0, `sandboxUpHeld no longer contains ${later}: re-point this test`);
    assert.ok(check < at, `the seed check must come before ${later}`);
  }
  assert.equal(source.match(/\bseedable\(cwd\)/g)?.length, 1, "asked once");
  // What it refuses with, for a directory that is no repository: the words say what to do, and it throws before any of the above.
  const { seedable } = await import("../src/seed.ts");
  const plain = temp("rlocal-unseedable");
  try {
    assert.throws(() => seedable(plain), /is not a git repository[\s\S]*git init/);
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
});

// ---- invariant I5: a destroyed sandbox's record ------------------------------------------------------------------

test("rlocal's record of a destroyed sandbox is closed only once the platform says it is gone: until then it is kept as destroying, and a question that could not be asked closes nothing", async () => {
  const { closeGone, destroyingSaid, readDestroying } = await import("../src/sandbox.ts");
  const entry = (id: string, label?: string) => ({ id, environment: "env-1", askedAt: "2026-12-07T00:00:00.000Z", ...(label ? { label } : {}) });
  const list = [entry("aaaaaaaa-1", "one"), entry("bbbbbbbb-2", "two"), entry("cccccccc-3")];
  // Gone, still there, could not be asked: only the first is closed.
  const seen = closeGone(list, id => (id === "aaaaaaaa-1" ? true : id === "bbbbbbbb-2" ? false : undefined));
  assert.deepEqual(seen.closed.map(each => each.id), ["aaaaaaaa-1"]);
  assert.deepEqual(seen.open.map(each => each.id), ["bbbbbbbb-2", "cccccccc-3"]);
  assert.deepEqual(closeGone(list, () => undefined), { open: list, closed: [] }, "a platform that cannot be asked closes nothing");
  assert.deepEqual(closeGone(list, () => true).open, []);
  // What is said: closed, or kept and why.
  assert.equal(destroyingSaid({ open: [], closed: [] }), "");
  assert.equal(destroyingSaid({ open: [], closed: [list[0]!] }), "the platform no longer lists it: its record is closed");
  assert.match(destroyingSaid(seen), /still lists two, cccccccc .*kept as "destroying" and closed when the platform no longer has them/);
  // The list is a file of its own beside the checkout's record, which goes on naming only what runs.
  const dir = temp("rlocal-destroying");
  try {
    assert.deepEqual(readDestroying(dir, "raildev"), []);
    writeFileSync(join(dir, "sandbox.raildev.destroying.json"), JSON.stringify({ kind: "rlocal.destroying", destroying: [list[1], { id: 7 }] }));
    assert.deepEqual(readDestroying(dir, "raildev"), [list[1]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // Every destroy that takes a sandbox out of the checkout's record lists it as destroying first, and then asks.
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  const destroy = source.slice(source.indexOf("async function sandboxDestroyHeld("), source.indexOf("export function sandboxStatus("));
  assert.equal([...destroy.matchAll(/noteDestroying\(loaded, /g)].length, 3, "one fork, keep-one, everything");
  assert.ok(destroy.indexOf("noteDestroying(loaded, [fork], environment);") < destroy.indexOf("writeSaved(loaded, { ...saved, forks: (saved.forks ?? []).filter(candidate => candidate.id !== fork.id) });"));
  assert.ok(destroy.indexOf("noteDestroying(loaded, [saved, ...(saved.forks ?? [])].filter(box => box.id), environment);") < destroy.lastIndexOf("rmSync(savedPath(loaded), { force: true });"));
  assert.equal([...destroy.matchAll(/await said\(\);/g)].length, 3);
  // Closing asks the platform itself and takes only its "no such sandbox" (or a final state) as gone.
  assert.match(source, /readSandbox\(entry\.id, entry\.environment\)\.then\(found => !found \|\| \/\^\(DESTROYED\|DELETED\)\$\/\.test\(found\.status\), error => \(\/not found\/i\.test\(String\(error\)\) \? true : undefined\)\)/);
  // rlocal's own project: closed on the project's deletion, in words.
  assert.ok(destroy.includes("Their records are closed on the project's deletion being acknowledged"));
});

test("no room for the size asked: the small size is asked for once, never the platform's 1 vCPU default; then the start fails with what the platform said", () => {
  // The ladder: anything larger than small goes to small; small has nothing below it.
  assert.deepEqual(smallerAfterNoRoom({ cpu: 4, memoryGB: 8 }), { cpu: 2, memoryGB: 2 });
  assert.deepEqual(smallerAfterNoRoom(SANDBOX_SIZES.large), SANDBOX_SIZES.small);
  assert.deepEqual(smallerAfterNoRoom(SANDBOX_SIZES.medium), SANDBOX_SIZES.small);
  assert.equal(smallerAfterNoRoom(SANDBOX_SIZES.small), undefined);
  // Followed to its end from every size: no step is under 2 vCPU, and it ends.
  for (const start of Object.values(SANDBOX_SIZES)) {
    let size: { cpu: number; memoryGB: number } | undefined = start;
    for (let steps = 0; size; steps += 1) {
      assert.ok(size.cpu >= 2, `${size.cpu} vCPU is asked for`);
      assert.ok(steps < 3, "the ladder does not end");
      size = smallerAfterNoRoom(size);
    }
  }
  const error = noRoomError([
    { size: { cpu: 4, memoryGB: 8 }, said: "raildev GraphQL (200): No stacker has capacity\n  at somewhere" },
    { size: { cpu: 2, memoryGB: 2 }, said: "Sandbox abc is FAILED." },
  ]);
  assert.match(error, /4 vCPU \/ 8 GB: raildev GraphQL \(200\): No stacker has capacity; 2 vCPU \/ 2 GB: Sandbox abc is FAILED\./);
  assert.doesNotMatch(error, /at somewhere/);
  assert.match(error, /does not run on 1 vCPU/);
  assert.match(error, /rlocal sandbox destroy/);
  assert.match(error, /RLOCAL_SANDBOX_SIZE=default/);
  // The code has no create left that asks for no size after a failure.
  const source = readFileSync(join(import.meta.dirname, "..", "src", "sandbox.ts"), "utf8");
  assert.doesNotMatch(source, /create\((false|undefined)\)/);
  assert.doesNotMatch(source, /using the default size/);
});

test("the platform's default size is made only when asked for by name, and the start's line says so", () => {
  assert.equal(askedSizeWords({ cpu: 2, memoryGB: 2 }, {}), "2 vCPU / 2 GB");
  assert.equal(askedSizeWords({ cpu: 4, memoryGB: 8 }, { RLOCAL_SANDBOX_SIZE: "default" }), "4 vCPU / 8 GB");
  assert.match(askedSizeWords(undefined, { RLOCAL_SANDBOX_SIZE: "default" }), /^the platform's default size \(RLOCAL_SANDBOX_SIZE=default/);
  assert.equal(askedSizeWords(undefined, {}), "size unknown");
  // The line the MCP reads keeps its shape: the size words hold no comma.
  assert.doesNotMatch(askedSizeWords(undefined, { RLOCAL_SANDBOX_SIZE: "default" }), /,/);
});

test("the record on disk carries a forked volume's credential names from the sync, not from the bring-up's return; a held snapshot fills a record that lacks them", () => {
  const project = checkout();
  const loaded = loadForSandbox({ cwd: project });
  const volume = (credentials: string[]) => ({ mountPath: "/data/db", source: "vi-production-db", service: "db", credentials });
  // What a start writes before the machine is reached: the volume, no names yet.
  const record = { id: "box-1", environment: "e", domains: {}, volumes: { db: volume([]) } };
  loaded.state.write("sandbox.json", `${JSON.stringify(record, null, 2)}\n`);
  assert.deepEqual(readSaved(loaded)?.volumes?.db?.credentials, []);
  assert.equal(lacksCredentialNames(record, ["db"]), true);

  // The sync's "staged" line, fresh snapshot: the names go into the record in memory and on disk at once.
  const inMemory = structuredClone(record);
  // Something else wrote the record meanwhile (the machine's size): it is kept.
  loaded.state.write("sandbox.json", `${JSON.stringify({ ...record, size: { cpu: 4, memoryMb: 7800 } }, null, 2)}\n`);
  recordCredentialNames(loaded, inMemory as never, { db: ["POSTGRES_PASSWORD"] });
  assert.deepEqual(inMemory.volumes.db.credentials, ["POSTGRES_PASSWORD"]);
  const onDisk = readSaved(loaded)!;
  assert.deepEqual(onDisk.volumes?.db?.credentials, ["POSTGRES_PASSWORD"]);
  assert.deepEqual(onDisk.size, { cpu: 4, memoryMb: 7800 });
  assert.equal(lacksCredentialNames(onDisk, ["db"]), false);
  // Names only, and nothing else of the record is touched.
  assert.deepEqual(Object.keys(onDisk).sort(), ["domains", "environment", "id", "size", "volumes"]);

  // Another sandbox's record is never written with this one's names.
  loaded.state.write("sandbox.json", `${JSON.stringify({ ...record, id: "box-2" }, null, 2)}\n`);
  recordCredentialNames(loaded, structuredClone(record) as never, { db: ["POSTGRES_PASSWORD"] });
  assert.deepEqual(readSaved(loaded)?.volumes?.db?.credentials, []);

  // A volume that is not forked, or a record with none, lacks nothing.
  assert.equal(lacksCredentialNames({ volumes: { db: volume(["POSTGRES_PASSWORD"]) } }, ["db"]), false);
  assert.equal(lacksCredentialNames(undefined, ["db"]), false);

  // Both paths of the bring-up end in the same write: the fresh snapshot's names, and on a held snapshot the names from what was handed before.
  const source = readFileSync(join(REPO, "src", "sandbox.ts"), "utf8");
  const held = source.slice(source.indexOf("snapshot = trust;"), source.indexOf("} else if (wantsSnapshot) {"));
  assert.match(held, /lacksCredentialNames\(saved, forked\) \? readHanded\(loaded\)\[box\.id\]/);
  assert.match(held, /credentials = await adoptedCredentials\(/);
  const staged = source.slice(source.indexOf('} else if (line === "staged") {'));
  assert.match(staged.slice(0, 2500), /if \(credentials\) recordCredentialNames\(loaded, saved!, \{ \[name\]: names \}\)/);
});

// ---- a template's disk carries another bring-up's records: none of them decides what this one runs ----------------

function templateDisk(): string {
  const dir = mkdtempSync(join(tmpdir(), "rlocal-template-records-"));
  mkdirSync(join(dir, "workspace"));
  mkdirSync(join(dir, "beside"));
  mkdirSync(join(dir, "build"));
  writeFileSync(join(dir, "state.json"), JSON.stringify({ secrets: { a: "kept" }, ports: { router: 80 }, applied: { api: { image: "rlocal/launchpad-api:1" } }, publicDomains: { api: "old-api.example@8102" }, slice: { only: ["api"], tree: ["web", "api"] }, environment: { environment: "e", truth: "file" }, images: { api: { ref: "oven/bun@sha256:1", use: "deployed", image: "oven/bun@sha256:1" } }, startTimeout: 9 }));
  writeFileSync(join(dir, "applied-up.json"), JSON.stringify({ at: "then", options: { maxReplicas: 2, slice: { only: ["api"] }, publicDomains: { api: "old-api.example@8102" }, frameOrigins: [] } }));
  for (const name of ["environment.json", "dev.json", "feed.json", "probes.json", "workspace/verified.json", "beside/compose.json", "build/api.inputs.json", "feed-token", "hold-port"]) writeFileSync(join(dir, name), "{}");
  return dir;
}
const runShell = (shell: string): string => spawnSync("sh", ["-c", shell], { encoding: "utf8" }).stdout;
const bound = { publicDomains: { api: "new-api.example@8102" }, frameOrigins: ["https://dashboard.example"] };

test("a start from an automatic template drops what the bring-up it was saved from recorded, and keeps the build records", () => {
  const dir = templateDisk();
  const said = runShell(templateRecordsShell("launchpad", "automatic", bound, dir));
  assert.match(said, /template-records dropped=7 state=environment,images,slice,startTimeout/);
  for (const name of TEMPLATE_RECORDS.dropped) assert.equal(existsSync(join(dir, name)), false, `${name} is another bring-up's`);
  for (const name of ["build/api.inputs.json", "feed-token", "hold-port"]) assert.equal(existsSync(join(dir, name)), true, `${name} is kept`);
  const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  // The link to an environment, the image decisions made about it, and the slice with its tree list are what made a
  // commit that could not build come up READY on the image its environment deployed.
  assert.deepEqual(Object.keys(state).sort(), ["applied", "frameOrigins", "ports", "publicDomains", "secrets"]);
  assert.deepEqual(state.publicDomains, bound.publicDomains);
  assert.deepEqual(state.frameOrigins, bound.frameOrigins);
  assert.equal(state.secrets.a, "kept");
});

test("a start from a named save keeps the saved work's records, and takes this sandbox's addresses and frame origins into them", () => {
  const dir = templateDisk();
  const said = runShell(templateRecordsShell("launchpad", "named", bound, dir));
  assert.match(said, /template-records dropped=0 state=none/);
  const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  assert.deepEqual(state.slice, { only: ["api"], tree: ["web", "api"] });
  assert.equal(state.environment.truth, "file");
  assert.deepEqual(state.publicDomains, bound.publicDomains);
  assert.deepEqual(state.frameOrigins, bound.frameOrigins);
  // The plan the daemon was last handed is what it plans from until this bring-up hands its own: it names this sandbox now.
  const handed = JSON.parse(readFileSync(join(dir, "applied-up.json"), "utf8"));
  assert.deepEqual(handed.options.publicDomains, bound.publicDomains);
  assert.deepEqual(handed.options.frameOrigins, bound.frameOrigins);
  assert.equal(handed.options.maxReplicas, 2);
  // Asked for the app's own headers: none in the state, and an empty list in the plan handed over (which says so, where absent would mean "as the state has it").
  runShell(templateRecordsShell("launchpad", "named", { publicDomains: bound.publicDomains, frameOrigins: [] }, dir));
  assert.equal("frameOrigins" in JSON.parse(readFileSync(join(dir, "state.json"), "utf8")), false);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "applied-up.json"), "utf8")).options.frameOrigins, []);
});

test("a template's records are settled after its disk is checked and before the daemon's session is started", () => {
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.match(source, /const stage: string\[\] = \[\.\.\.\(options\.before\?\.first \? \[options\.before\.first\] : \[\]\), \.\.\.records, /);
  assert.ok(source.indexOf("...records, ...(early ?") < source.indexOf('if (early) stage.push(signal("session")'), "the session line comes after");
  assert.match(source, /began\.path === "automatic-template" \|\| \(began\.path === "template" && automaticNamed\(named\)\) \? \{ templateDisk: "automatic" as const \} : began\.path === "template" \|\| began\.path === "capture" \? \{ templateDisk: "named" as const \}/);
  // A shell that cannot run its script never fails the start.
  assert.match(templateRecordsShell("launchpad", "automatic", bound), /\|\| true$/);
});

test("an automatic template named by hand (--from-template auto-...) is an automatic template's disk: its records are dropped like any other's", () => {
  // The name rlocal gives: auto-<project>-<slice, 8 hex>-<inputs, 8 hex>, of any project.
  assert.equal(automaticNamed("auto-launchpad-97c34046-bde80b3e"), true);
  assert.equal(automaticNamed("auto-my-app.v2-00000000-ffffffff"), true);
  // A person's own save, whatever it begins with, keeps its records.
  for (const name of ["before-migration", "auto-thing", "auto-launchpad-97c34046", "auto-launchpad-97c34046-bde80b3e-mine", "launchpad-97c34046-bde80b3e", undefined]) assert.equal(automaticNamed(name), false, String(name));
});

test("a record on a template's disk that cannot be read is said, never left without a word; one that is not there is not", () => {
  const dir = templateDisk();
  writeFileSync(join(dir, "state.json"), "{ this is not json");
  const said = runShell(templateRecordsShell("launchpad", "automatic", bound, dir));
  assert.match(said, /template-records dropped=7 state=none unread=state\.json/);
  assert.equal(readFileSync(join(dir, "state.json"), "utf8"), "{ this is not json", "left as it was");
  // A named save: both records are settled, and both are named when neither can be read.
  const both = templateDisk();
  writeFileSync(join(both, "state.json"), "");
  writeFileSync(join(both, "applied-up.json"), "[");
  assert.match(runShell(templateRecordsShell("launchpad", "named", bound, both)), /template-records dropped=0 state=none unread=state\.json,applied-up\.json/);
  // Not there at all: nothing to follow, nothing to say.
  const none = templateDisk();
  rmSync(join(none, "applied-up.json"));
  assert.match(runShell(templateRecordsShell("launchpad", "named", bound, none)), /template-records dropped=0 state=none\n?$/);
  // The words, and that the bring-up prints them from the line.
  assert.match(templateRecordsUnread("state.json"), /^state\.json on the template's disk could not be read or written back, so it was left as the bring-up it was saved from wrote it: /);
  assert.match(templateRecordsUnread("state.json,applied-up.json"), /^state\.json, applied-up\.json on the template's disk could not be read or written back, so they were left /);
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.match(source, /if \(records\[3\]\) say\(`\$\{sym\.warn\} \$\{c\.dim\(templateRecordsUnread\(records\[3\]\)\)\}`\)/);
});

test("no automatic template is saved from a sandbox where a code service's image is not built from its workspace, or where that cannot be told", () => {
  const good = { service: "web", ok: true, image: "rlocal/launchpad-web:aaa", detail: "built from the code in this workspace as it is" };
  assert.equal(automaticSaveRefused({ known: true, images: [good] }), undefined);
  assert.equal(automaticSaveRefused({ known: true, images: [] }), undefined, "a slice with no code service has nothing to prove");
  const foreign = { service: "api", ok: false, image: "oven/bun@sha256:3aa0", detail: "api runs oven/bun@sha256:3aa0, which its environment deployed: it is not built from the code in this workspace, so nothing in this workspace was checked for api" };
  assert.match(automaticSaveRefused({ known: true, images: [good, foreign] })!, /^api runs oven\/bun@sha256:3aa0, which its environment deployed/);
  // Cannot tell: the daemon did not answer, has no such route, or could not read its records. No template.
  for (const answer of [undefined, {}, { known: false }, { known: true }]) assert.match(automaticSaveRefused(answer as never)!, /cannot be told/);
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  // Asked before the platform is asked for anything, and said in one line of the job's log.
  assert.ok(source.indexOf("const refused = automaticSaveRefused(images);") < source.indexOf("// Saved already (by another checkout with the same build inputs"));
  assert.match(source, /No automatic template was saved from sandbox \$\{box\.id\}: \$\{refused\}\./);
});

test("a fork's disk has its own addresses and frame origins written into its base's records before its daemon starts", () => {
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.match(source, /env: \{ RLOCAL_COPY_OF: source\.id \},\n\s+copy: true,\n[^\n]*\n\s+templateDisk: "named",/);
});

test("warm starts: a slice that contains a saved one starts from that one's disk (the nearest: most services, then most volumes), says which services are reused and which are built, and never from a slice it does not contain", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  const at = (name: string, hoursAgo: number, volumeMountPaths: string[] = []) => ({ name, createdAt: new Date(now.getTime() - hoursAgo * 3600_000).toISOString(), volumeMountPaths });
  const slug = "launchpad";
  const wanted = ["--only", "web,api,unfurl"];
  const forks = ["db", "cache"];
  const smaller = smallerSlices(slug, wanted, forks);
  const stemOf = (only: string, volumes = forks) => sliceStem(slug, ["--only", only], volumes);
  // The names a smaller slice's own bring-up has: the agent's order kept, and sorted; the same volumes first.
  assert.equal(smaller[0]!.stem, stemOf("web,api"));
  assert.deepEqual([smaller[0]!.has, smaller[0]!.adds], [["web", "api"], ["unfurl"]]);
  assert.ok(smaller.some(each => each.stem === stemOf("api,web")), "the sorted order is tried too");
  assert.ok(smaller.some(each => each.stem === stemOf("api", ["db"])), "one service, fewer volumes");
  assert.ok(!smaller.some(each => each.stem === sliceStem(slug, wanted, forks)), "never the slice itself");
  assert.ok(!smaller.some(each => each.stem === stemOf("web,api,worker")), "never a slice it does not contain");
  const rank = (stem: string) => smaller.findIndex(each => each.stem === stem);
  assert.ok(rank(stemOf("web,api")) < rank(stemOf("web,api", ["db"])) && rank(stemOf("web,api", ["db"])) < rank(stemOf("web")), "two services before one; the same volumes before fewer");
  // The whole app names no slice; one service contains nothing smaller; two --only flags are not guessed at.
  assert.deepEqual(smallerSlices(slug, [], forks), []);
  assert.deepEqual(smallerSlices(slug, ["--only", "api"], forks), []);
  assert.deepEqual(smallerSlices(slug, ["--only", "api", "--only", "web"], forks), []);
  assert.equal(smallerSlices(slug, ["--only=web,api", "--no-watch"], forks)[0]!.stem, sliceStem(slug, ["--only=web", "--no-watch"], forks));
  // Bounded: eight services give one or two taken out, not every subset.
  assert.ok(smallerSlices(slug, ["--only", "a,b,c,d,e,f,g,h"], []).every(each => each.has.length >= 6));

  const automatic = `${sliceStem(slug, wanted, forks)}11111111`;
  const choose = (listed: ReturnType<typeof at>[], nearest = true) => chooseStart({ automatic, listed, wantsVolumes: true, templateData: false, nearest, now, smaller });
  const webApi = `${stemOf("web,api")}22222222`;
  const apiOnly = `${stemOf("api")}33333333`;
  // The found case: web+api is saved, web+api+unfurl is asked for.
  assert.deepEqual(choose([at(webApi, 2), at(apiOnly, 1)]), { path: "automatic-template", template: webApi, data: "environment", nearest: true, smaller: { has: ["web", "api"], adds: ["unfurl"] } });
  assert.deepEqual(choose([at(apiOnly, 1)]), { path: "automatic-template", template: apiOnly, data: "environment", nearest: true, smaller: { has: ["api"], adds: ["web", "unfurl"] } });
  // Its own slice's disk wins over a smaller one's; exact wins over both.
  assert.deepEqual(choose([at(webApi, 0), at(`${sliceStem(slug, wanted, forks)}99999999`, 5)]), { path: "automatic-template", template: `${sliceStem(slug, wanted, forks)}99999999`, data: "environment", nearest: true });
  assert.deepEqual(choose([at(webApi, 0), at(automatic, 5)]), { path: "automatic-template", template: automatic, data: "environment" });
  // Never: a slice with a service this one has not, one with data, one past the age, or with the fallback off.
  for (const other of [at(`${stemOf("web,api,worker")}22222222`, 0), at(webApi, 0, ["/data/db"]), at(webApi, 15 * 24)]) assert.equal(choose([other]).path, "cold", other.name);
  assert.equal(choose([at(webApi, 2)], false).path, "cold");
});

test("what the after-check of an automatic save sees of Docker when something was built while the disk was taken: an image that was finished, and not one still being written (the shell, run here)", async () => {
  const { wholeAfterShell, vouchedFor, WHOLE_FILE } = await import("../src/sandbox.ts");
  const { createHash } = await import("node:crypto");
  const root = mkdtempSync(join(tmpdir(), "rlocal-after-docker-"));
  const [manifest, bin, dockerDir, tool] = [join(root, "template-whole"), join(root, "bin"), join(root, "var-lib-docker"), join(root, "tool")];
  for (const dir of [bin, dockerDir, tool]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(tool, "cli.ts"), "rlocal\n");
  // A docker that answers from files: its images, and the containers it says are running.
  writeFileSync(join(bin, "docker"), `#!/bin/sh\ncase "$1" in images) cat "${root}/images" ;; ps) cat "${root}/running" 2>/dev/null ;; esac\n`);
  chmodSync(join(bin, "docker"), 0o755);
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const imagesLine = (ids: string[]) => `images ${ids.length} ${sha([...ids].sort().map(id => `${id}\n`).join(""))}`;
  const before = ["sha256:aaa", "sha256:bbb"];
  const write = () => {
    writeFileSync(join(root, "images"), before.map(id => `${id}\n`).join(""));
    writeFileSync(`${manifest}.at`, "");
    const body = ["save box-1 automatic", imagesLine(before), `hash ${sha("rlocal\n")} ${join(tool, "cli.ts")}`].map(line => `${line}\n`).join("");
    writeFileSync(manifest, `${body}end ${sha(body)}\n`);
    spawnSync("sleep", ["1.1"]);
  };
  // An automatic save vouches for rlocal's own tree and the home's files, no store, and never Docker's directory.
  const vouched = vouchedFor("app", "automatic");
  assert.deepEqual(vouched.stores, []);
  assert.ok(!vouched.trees.some(tree => tree.startsWith("/var/lib/docker")));
  const after = wholeAfterShell("app", { trees: [], stores: [] });
  const run = () => spawnSync("sh", ["-c", `head() { if [ "$2" = "-1" ]; then sed '$d' "$3"; else command head "$@"; fi; }\n${after.replaceAll(WHOLE_FILE, manifest)}`], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  // (i) Nothing happened: vouched.
  write();
  assert.equal(run().stdout.trim(), "whole=ok");
  // (ii) A build ENDED while the disk was taken (an image Docker now lists): seen, in these words, and the copy is not kept.
  write();
  writeFileSync(join(root, "images"), [...before, "sha256:ccc"].map(id => `${id}\n`).join(""));
  const finished = run();
  assert.equal(finished.status, 48);
  assert.equal(finished.stdout.trim(), "whole=Docker's images are not the ones that were saved");
  // (iii) A build STILL RUNNING when the check is made (layers and build cache being written under Docker's
  // directory, a container started, no image listed yet): NOT seen. This is why the hold must not end under a capture:
  // the after-check is the guard for rlocal's trees and for finished images, not for Docker's directory in motion.
  write();
  writeFileSync(join(dockerDir, "layer-being-written"), "half");
  writeFileSync(join(root, "running"), "app-api-1\n");
  const inFlight = run();
  assert.equal(inFlight.stdout.trim(), "whole=ok", inFlight.stderr);
  rmSync(root, { recursive: true, force: true });
});

test("an automatic save's hold never ends by its own time under a capture in flight: it is asked again well inside its length until the platform answers, and given up at a ceiling", async () => {
  assert.ok(SAVE_HOLD_RENEW_MS * 2 + 15_000 <= SAVE_HOLD_S * 1000, "two periods and one renewal's own timeout fit inside the hold: one renewal may go unanswered");
  assert.ok(SAVE_HOLD_CEILING_MS > SAVE_HOLD_S * 1000 && SAVE_HOLD_CEILING_MS <= 300_000, "the ceiling is past one hold and inside the platform request's own timeout");
  // A clock of the test's own: sleeping moves it; the hold is the daemon's, 60 s from the last time it was asked.
  const world = (captureMs: number, answers: (at: number) => "renewed" | "lost" | "unknown" = () => "renewed") => {
    let now = 0;
    let holdUntil = SAVE_HOLD_S * 1000;
    let lapsedUnderCapture = false;
    const renewedAt: number[] = [];
    let finish!: (value: { name: string }) => void;
    const capture = new Promise<{ name: string }>(resolve => (finish = resolve));
    const sleep = async (ms: number): Promise<void> => {
      // The time passes in steps: the capture ends in its own time, and the hold in its own.
      for (const end = now + ms; now < end; ) {
        now = Math.min(end, now + 1000);
        if (now > holdUntil && now <= captureMs) lapsedUnderCapture = true;
        if (now >= captureMs) finish({ name: "unchecked.box.x" });
      }
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    const renew = async (): Promise<"renewed" | "lost" | "unknown"> => {
      const said = answers(now);
      renewedAt.push(now);
      if (said === "renewed") holdUntil = now + SAVE_HOLD_S * 1000;
      return said;
    };
    return { capture: () => capture, renew, sleep, renewedAt, lapsed: () => lapsedUnderCapture, now: () => now };
  };
  // A capture of 150 s, which outlasts the hold twice over: renewed every 20 s, the hold never lapses under it.
  const long = world(150_000);
  const taken = await capturedUnderHold(long.capture, long.renew, { sleep: long.sleep });
  assert.equal(taken.how, "taken");
  assert.deepEqual(long.renewedAt, [20_000, 40_000, 60_000, 80_000, 100_000, 120_000, 140_000]);
  assert.equal(long.lapsed(), false, "the hold was in force at every second of the capture");
  assert.equal(taken.how === "taken" && taken.lost, false);
  assert.equal(taken.how === "taken" && taken.taken.name, "unchecked.box.x");
  // The same capture without renewals is the old behaviour: the hold ends by its timer at 60 s, under the capture.
  const old = world(150_000, () => "unknown");
  await capturedUnderHold(old.capture, old.renew, { sleep: old.sleep });
  assert.equal(old.lapsed(), true);
  // A short capture asks nothing more of the daemon.
  const short = world(10_000);
  assert.deepEqual(await capturedUnderHold(short.capture, short.renew, { sleep: short.sleep }), { how: "taken", taken: { name: "unchecked.box.x" }, renewals: 0, lost: false });
  // One renewal unanswered: the next is still inside the hold (40 s after the last one that was).
  const dropped = world(150_000, at => (at === 60_000 ? "unknown" : "renewed"));
  const through = await capturedUnderHold(dropped.capture, dropped.renew, { sleep: dropped.sleep });
  assert.equal(dropped.lapsed(), false);
  assert.equal(through.how === "taken" && through.lost, false);
  // A renewal that finds another hold than the one it had (the daemon took a new one: the old one had ended): the copy is not vouched.
  const broken = world(90_000, at => (at === 40_000 ? "lost" : "renewed"));
  const unvouched = await capturedUnderHold(broken.capture, broken.renew, { sleep: broken.sleep });
  assert.equal(unvouched.how === "taken" && unvouched.lost, true);
  // Never without end: a capture the platform does not answer is given up at the ceiling, with the capture handed back to be deleted when it does answer.
  const never = world(10 * 60_000);
  const gaveUp = await capturedUnderHold(never.capture, never.renew, { sleep: never.sleep });
  assert.equal(gaveUp.how, "ceiling");
  assert.equal(gaveUp.how === "ceiling" && gaveUp.afterMs, SAVE_HOLD_CEILING_MS);
  assert.equal(never.renewedAt.at(-1), SAVE_HOLD_CEILING_MS - SAVE_HOLD_RENEW_MS, "no renewal at the ceiling itself: the hold is lifted there");
  assert.equal(never.lapsed(), false);
  // A capture that fails fails as it did.
  await assert.rejects(capturedUnderHold(() => Promise.reject(new Error("checkpoint in progress")), async () => "renewed", { sleep: async () => {} }), /in progress/);
  // What the daemon's answer to a hold asked again means: only its own word that it is the same hold counts.
  assert.equal(renewalSaid({ status: 200, reply: { held: true, renewed: true } }), "renewed");
  assert.equal(renewalSaid({ status: 200, reply: { held: true } }), "lost", "held, but a new hold: the one before ended by its time");
  assert.equal(renewalSaid({ status: 200, reply: { held: false } }), "lost");
  assert.equal(renewalSaid(undefined), "unknown");
  assert.equal(renewalSaid({ status: 502, reply: null }), "unknown");
  // In the save: the hold is renewed around the platform's capture, a lost hold is a copy that moved, and the ceiling lifts the hold and deletes the copy.
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.match(source, /const under = renewHold \? await capturedUnderHold\(\(\) => asked, renewHold\)/);
  assert.match(source, /const moved = under\.lost \? `the hold on the sandbox's builds ended while the platform took the disk/);
  assert.match(source, /if \(under\.how === "ceiling"\) \{[\s\S]{0,400}await liftHold\?\.\(\);[\s\S]{0,700}deleteTemplate\(saved\.environment!, late\)/);
});

test("the platform's listing decides whether a bring-up saves its automatic template: a record of one the platform no longer holds is dropped and the save is made", () => {
  const name = "auto-launchpad-aaaaaaaa-11111111";
  const cold = { path: "cold", reason: "nothing built for this slice is saved yet", saves: name } as const;
  const there = [{ name, volumeMountPaths: [] as string[] }];
  // Found live: the record named a template the platform had evicted; the start promised a save and made none.
  assert.deepEqual(automaticSave({ automatic: name, began: cold, recorded: true, listed: [] }), { save: true, forget: true });
  assert.deepEqual(automaticSave({ automatic: name, began: { path: "reused" }, recorded: true, listed: [{ name: "auto-launchpad-bbbbbbbb-11111111", volumeMountPaths: [] }] }), { save: true, forget: true });
  // The promise on the cold line is kept whatever the record says, also when the listing could not be read (the save job reads it itself).
  assert.deepEqual(automaticSave({ automatic: name, began: cold, recorded: true, listed: undefined }), { save: true, forget: false });
  assert.deepEqual(automaticSave({ automatic: name, began: cold, recorded: false, listed: [] }), { save: true, forget: false });
  // Listed: nothing to save, whatever the record says; a record is kept.
  assert.deepEqual(automaticSave({ automatic: name, began: { path: "reused" }, recorded: false, listed: there }), { save: false, forget: false });
  assert.deepEqual(automaticSave({ automatic: name, began: { path: "reused" }, recorded: true, listed: there }), { save: false, forget: false });
  // One that carries data is not the automatic template of this name: saved (the save replaces it by name).
  assert.deepEqual(automaticSave({ automatic: name, began: cold, recorded: true, listed: [{ name, volumeMountPaths: ["/data"] }] }), { save: true, forget: true });
  // A reused sandbox whose listing could not be read: nothing was promised, and the record is not dropped on no evidence.
  assert.deepEqual(automaticSave({ automatic: name, began: { path: "reused" }, recorded: true, listed: undefined }), { save: false, forget: false });
  // Started from its own template (the touch is another rule), or no automatic template at all.
  assert.deepEqual(automaticSave({ automatic: name, began: { path: "automatic-template", template: name, data: "none" }, recorded: true, listed: [] }), { save: false, forget: false });
  assert.deepEqual(automaticSave({ automatic: undefined, began: cold, recorded: false, listed: [] }), { save: false, forget: false });
  // Started from another slice's disk (or another build's): its own is saved.
  assert.deepEqual(automaticSave({ automatic: name, began: { path: "automatic-template", template: "auto-launchpad-aaaaaaaa-22222222", data: "none", nearest: true }, recorded: false, listed: [{ name: "auto-launchpad-aaaaaaaa-22222222", volumeMountPaths: [] }] }), { save: true, forget: false });
});

test("warm starts: eight slices keep a template; the one evicted is the slice least recently used, because a template that is started from while at risk is saved again", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  const at = (name: string, hoursAgo: number) => ({ name, createdAt: new Date(now.getTime() - hoursAgo * 3600_000).toISOString(), volumeMountPaths: [] as string[] });
  const name = (slice: number, inputs = 1) => `auto-launchpad-${String(slice).repeat(8)}-${String(inputs).repeat(8)}`;
  assert.equal(AUTO_TEMPLATE_SLICES, 8);
  // Nine slices, slice 1 saved first: a ninth save evicts the oldest date.
  const nine = [1, 2, 3, 4, 5, 6, 7, 8].map(slice => at(name(slice), 10 - slice));
  assert.deepEqual(evicted(nine, "launchpad", name(9), now), [name(1)]);
  assert.deepEqual(evicted(nine.slice(1), "launchpad", name(9), now), [], "eight slices are kept");
  // Slice 1 is started from: it is in the older half, so it is saved again...
  assert.equal(touchWanted(nine, "launchpad", name(1), now), true);
  assert.equal(touchWanted(nine, "launchpad", name(4), now), true, "the fifth newest of eight is in the older half");
  assert.equal(touchWanted(nine, "launchpad", name(5), now), false, "the newer half is not saved again: nothing can evict it yet");
  assert.equal(touchWanted(nine, "launchpad", name(8), now), false);
  // ...and with its new date the ninth save evicts slice 2, the one nobody used: least recently used, not first saved.
  const touched = [at(name(1), 0.1), ...nine.slice(1)];
  assert.deepEqual(evicted(touched, "launchpad", name(9), now), [name(2)]);
  // Age: a template in the newer half whose date is past half the age is saved again when used; one not listed, a person's, or another project's, never.
  assert.equal(touchWanted([at(name(1), 8 * 24)], "launchpad", name(1), now), true);
  assert.equal(touchWanted([at(name(1), 6 * 24)], "launchpad", name(1), now), false);
  assert.equal(touchWanted([], "launchpad", name(1), now), false);
  assert.equal(touchWanted([at("pinned-posts", 300)], "launchpad", "pinned-posts", now), false);
  // The start says the save, and the job is told it is one: in the code's own text.
  const source = readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.match(source, /else if \(automatic && began\.path === "automatic-template" && began\.template === automatic && began\.data !== "template" && touchWanted\(listedAtStart \?\? \[\], loaded\.plan\.slug, automatic\)\) saveAutomaticLater\(loaded, automatic, true\);/);
  assert.match(source, /if \(!touch && \(await listTemplates\(saved\.environment\)/, "a job that saves it again is not stopped by \"saved already\"");
});
