// Stages a story's starting code AT HOME, after the sandbox is up and open: the commit the door B story makes in
// its copy is made in the sandbox's own repository instead (the person switched to that branch where they work).
// The commit is built in a scratch clone of the run's copy on this machine (the copy itself is not touched),
// carried as one patch, and applied in the sandbox with `git am`. The workspace daemon there sees the files change
// and applies them, as it does for any edit made at home.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca test/door-a/stage-home.ts --label s3 --stage s3
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../loops/lib.ts";
import { aimAtRaildev, evidenceDir, execInSandbox, loadState, option } from "./lib.ts";
import { STAGES } from "./stages.ts";

const state = loadState(option("--label", "s3"));
const stage = option("--stage", state.label);
if (!STAGES[stage]) throw new Error(`no stage "${stage}"`);
await aimAtRaildev();
const temp = realpathSync(mkdtempSync(join(tmpdir(), `door-a-stage-${stage}-`)));
const clone = join(temp, "launchpad");
spawnSync("git", ["clone", "-q", state.copy!.project, clone], { encoding: "utf8" });
git(clone, "config", "user.email", "person@example.invalid");
git(clone, "config", "user.name", "The person");
const made = STAGES[stage]({ project: clone } as any);
const branch = git(clone, "rev-parse", "--abbrev-ref", "HEAD").trim();
const patch = git(clone, "format-patch", "-1", "--stdout");
rmSync(temp, { recursive: true, force: true });
const encoded = Buffer.from(patch).toString("base64");
const ran = await execInSandbox(state, `cd /work/${state.slug} && echo ${encoded} | base64 -d > /tmp/stage.patch && (git rev-parse --verify -q ${branch} >/dev/null || git checkout -q -b ${branch}) && git -c user.email=person@example.invalid -c user.name="The person" am -q /tmp/stage.patch 2>&1 | tail -n 3; rm -f /tmp/stage.patch; echo "__branch $(git rev-parse --abbrev-ref HEAD)"; echo "__log $(git log --oneline -2 | tr '\\n' '|')"; echo "__status $(git status --porcelain | wc -l) uncommitted"; date -u +"__at %FT%TZ"`, 90_000);
const text = `staged at home: ${made} (branch ${branch}), ${patch.length} bytes of patch\n${ran.output}\n`;
writeFileSync(join(evidenceDir(state), `stage-home.${stage}.txt`), text);
console.log(text);
process.exit(/__branch /.test(ran.output) && ran.output.includes(made.split(" ").slice(1).join(" ").slice(0, 30)) ? 0 : 1);
