// Gets the project into a sandbox as a real git repository, for the probe (docs/design/workspace.md
// 3.1 "Seed", done by hand as 7.3 item 4 allows).
//
// What the design does: the client makes a `git bundle`, sends it through the Files API, and the
// daemon fetches it into an empty /work/<project> and checks out the work branch BEFORE anything
// is built. What this prototype does, because the bring-up is still the old one (not edited): the
// old `rlocal sandbox up` has already put the files of the seed checkout at /work/<slug> (without
// .git) and built from them. This then sends a bundle of the seed checkout's history through the
// existing upload path (one `railway sandbox exec` whose stdin is a tar), fetches it into a new
// repository in that same directory, and points a branch named for the sandbox at the seeded
// commit with the index read from it. The files already there are the commit's files, so the
// repository is clean (or shows exactly the seed checkout's uncommitted changes), and the running
// services are built from that directory. The same exec carries the helper.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execIn, packParts } from "../../src/sandbox.ts";

export interface Seeded {
  dir: string;
  branch: string;
  commit: string;
  bundleBytes: number;
  /** False when the repository was already there (a second attach to the same sandbox). */
  fresh: boolean;
  status: string;
  helperCommand: string;
  ms: number;
}

const STATE = "/work/.rlocal-probe";

export async function seedWorkspace(options: { seed: string; slug: string; sandbox: string; environment: string; project?: string }): Promise<Seeded> {
  const began = Date.now();
  const dir = `/work/${options.slug}`;
  const branch = `rlocal/${options.sandbox.slice(0, 8)}`;
  const git = (...args: string[]) => spawnSync("git", ["-C", options.seed, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const commit = git("rev-parse", "HEAD").stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("the seed checkout is not a git repository with a commit");
  const scratch = mkdtempSync(join(tmpdir(), "probe-seed-"));
  let bundle: Buffer;
  try {
    const made = git("bundle", "create", join(scratch, "seed.bundle"), "HEAD", "--branches");
    if (made.status !== 0) throw new Error(`git bundle create: ${made.stderr.trim()}`);
    bundle = readFileSync(join(scratch, "seed.bundle"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const input = packParts([
    { name: "seed.bundle", data: bundle },
    { name: "helper.cjs", data: readFileSync(join(import.meta.dirname, "helper.cjs")) },
  ]);
  const script = [
    `mkdir -p ${STATE} && tar -xf - -C ${STATE} || exit 1`,
    `cd ${dir} || { echo "no ${dir} in the sandbox"; exit 1; }`,
    `git config --global --add safe.directory '*'`,
    `if [ ! -d .git ]; then`,
    `  git init -q . && git config core.fileMode false && git config user.name rlocal && git config user.email rlocal@sandbox.invalid || exit 1`,
    `  git bundle verify -q ${STATE}/seed.bundle || exit 1`,
    `  git fetch -q ${STATE}/seed.bundle '+refs/heads/*:refs/remotes/host/*' || exit 1`,
    `  git update-ref refs/heads/${branch} ${commit} && git symbolic-ref HEAD refs/heads/${branch} && git read-tree HEAD || exit 1`,
    `  printf '.rlocal-sync\\n*.rlocal-*.tmp\\n' >> .git/info/exclude`,
    `  echo "@fresh"`,
    `fi`,
    `echo "@head $(git rev-parse HEAD) $(git rev-parse --abbrev-ref HEAD)"`,
    `echo "@status"; git status --porcelain --untracked-files=all | head -40`,
  ].join("\n");
  const box = { id: options.sandbox, project: options.project, environment: options.environment, domains: {} };
  let ran = { status: 1, output: "" };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    ran = await execIn(options.seed, box as never, script, { input, timeoutMs: 120_000 });
    if (ran.status === 0 || /@head /.test(ran.output)) break;
    await new Promise(resolve => setTimeout(resolve, 4000));
  }
  const head = /@head ([0-9a-f]{40}) (\S+)/.exec(ran.output);
  if (ran.status !== 0 || !head) throw new Error(`seeding the repository in the sandbox failed (exit ${ran.status}): ${ran.output.trim().split("\n").slice(-4).join(" | ")}`);
  return {
    dir,
    branch: head[2]!,
    commit: head[1]!,
    bundleBytes: bundle.length,
    fresh: ran.output.includes("@fresh"),
    status: ran.output.slice(ran.output.indexOf("@status") + 8).trim(),
    helperCommand: `node ${STATE}/helper.cjs ${dir} ${options.sandbox} /opt/rlocal`,
    ms: Date.now() - began,
  };
}
