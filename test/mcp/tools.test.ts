import assert from "node:assert/strict";
import { test } from "node:test";
import { changesScript, describeChanges, describeDiff, parseChanges, verifiedOf } from "../../mcp/changes.ts";
import { HANDOVER_PATH, PROFILE_GUARD, describeOpen, handoverNote, insideServerConfig, parsePrepared, prepareScript } from "../../mcp/open.ts";
import { notShippable } from "../../mcp/server.ts";
import { describeEdit, nearest, occurrences, refusalHelp } from "../../mcp/workspace.ts";
import type { EditReply, Operation } from "../../mcp/workspace.ts";

// The pure halves of: the refusal that helps the retry, what changed (from the sandbox's own git), open, and what ship will ship.

const WHERE = { sandbox: { id: "4aa004c5-b4df-44a2-8b7a-9afeac89ec7d", name: "pinned-posts" }, branch: "pinned-posts", generation: 3, applied: 3 };
const FILE = ["import { db } from './db';", "", "export async function list(limit: number) {", "\tconst rows = await db.query('select * from posts order by id desc limit $1', [limit]);", "\treturn rows.map(row => ({ id: row.id, title: row.title }));", "}", ""].join("\n");

test("a refused edit makes the first retry succeed: it says exactly which operation failed and shows the nearest actual text of the file, with where it differs", () => {
  // The agent typed spaces where the file has a tab, and one word wrong.
  const old = "    const rows = await db.query('select * from posts order by created desc limit $1', [limit]);\n    return rows.map(row => ({ id: row.id, title: row.title }));";
  const near = nearest(FILE, old)!;
  assert.equal(near.from, 4);
  assert.deepEqual(near.lines, FILE.split("\n").slice(3, 5));
  assert.equal(near.whitespaceOnly, false);
  assert.equal(near.differs?.line, 4);
  const refused: EditReply = { where: WHERE, ok: false, refused: { index: 1, path: "apps/api/src/list.ts", reason: "no-match" } };
  const operations: Operation[] = [{ op: "replace", path: "apps/web/page.tsx", old: "a", new: "b" }, { op: "replace", path: "apps/api/src/list.ts", old, new: "x" }, { op: "delete", path: "old.ts" }];
  const text = describeEdit(refused, operations, refusalHelp(refused.refused!, operations[1], FILE));
  assert.match(text, /NOTHING WAS CHANGED \(all or none\): operation 2 of 3 \(apps\/api\/src\/list\.ts\) was refused: old was not found/);
  assert.match(text, /The other 2 operations were not applied either: send the whole call again with operation 2 corrected\./);
  assert.match(text, /The nearest text in apps\/api\/src\/list\.ts, at lines 4-5, exactly as the file has it:\n4: \tconst rows = await db\.query\('select \* from posts order by id desc limit \$1', \[limit\]\);\n5: \treturn rows\.map/);
  assert.match(text, /First difference, at line 4: the file has "\\tconst rows = await db\.query\('select \* from posts order by id desc/);
  assert.match(text, /Copy old from the lines above \(without the line numbers\)\./);
  // The lines shown, copied, are an old that matches: the retry lands.
  assert.equal(occurrences(FILE, near.lines.join("\n")).length, 1);
});

test("a refused edit that differs only in indentation says so; one that matches several times gives the lines; one that resembles nothing says to search", () => {
  const spaces = "    return rows.map(row => ({ id: row.id, title: row.title }));";
  const help = refusalHelp({ index: 0, path: "list.ts", reason: "no-match" }, { op: "replace", path: "list.ts", old: spaces, new: "x" }, FILE);
  assert.match(help, /at line 5, exactly as the file has it:\n5: \treturn rows\.map/);
  assert.match(help, /It differs from old only in whitespace \(indentation or line ends\), first at line 5: the file has "\\treturn rows/);
  const twice = "row.id";
  assert.deepEqual(occurrences("a\nrow.id row.id\nrow.id\n", twice), [2, 2, 3]);
  assert.match(refusalHelp({ index: 0, path: "list.ts", reason: "many-matches", matches: 3 }, { op: "replace", path: "list.ts", old: twice, new: "x" }, "a\nrow.id row.id\nrow.id\n"), /old occurs at lines 2, 2, 3 of list\.ts\. Extend old with the line before or after/);
  assert.match(refusalHelp({ index: 0, path: "list.ts", reason: "no-match" }, { op: "replace", path: "list.ts", old: "zzz qqq", new: "x" }, FILE), /Nothing in list\.ts resembles old: check the path/);
  // No whole line agrees, but the words do: the line that shares them is shown.
  assert.equal(nearest(FILE, "export function list(limit)")?.from, 3);
  // Only replacements are helped, and only when the file could be read.
  assert.equal(refusalHelp({ index: 0, path: "a", reason: "stale" }, { op: "replace", path: "a", old: "x", new: "y" }, FILE), "");
  assert.equal(refusalHelp({ index: 0, path: "a", reason: "no-match" }, { op: "replace", path: "a", old: "x", new: "y" }, undefined), "");
  assert.equal(describeEdit({ where: WHERE, ok: false, refused: { index: 0, path: "a", reason: "missing" } }, [{ op: "delete", path: "a" }]).split("\n").length, 2);
});

const OUTPUT = ["__branch pinned-posts", "__head 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222", "__base 3333333333333333333333333333333333333333", "__commits", "aaaaaaa pin posts by id", "bbbbbbb rlocal: uncommitted at seed", "__status", " M apps/api/src/list.ts", "?? apps/api/migrations/004.sql", "__stat", " apps/api/src/list.ts | 4 ++--", " 1 file changed, 2 insertions(+), 2 deletions(-)", "__diff", "diff --git a/apps/api/src/list.ts b/apps/api/src/list.ts", "+new", "", "__end", ""].join("\n");

test("what changed is read from the sandbox's own git through its daemon: branch, commit, base, commits since, uncommitted changes and the diff, in one request", () => {
  const script = changesScript({ diff: true, paths: ["apps/api", "it's"] });
  assert.match(script, /status --porcelain=v1/);
  assert.match(script, /\/work\/\.rlocal\/seed\.json/);
  assert.match(script, /'it'\\''s'/);
  assert.doesNotMatch(script, /git (add|commit|checkout|reset|stash)/, "nothing is written");
  const changes = parseChanges(OUTPUT, WHERE)!;
  assert.deepEqual([changes.branch, changes.head.slice(0, 4), changes.tree.slice(0, 4), changes.base?.slice(0, 4)], ["pinned-posts", "1111", "2222", "3333"]);
  assert.deepEqual(changes.commits, ["aaaaaaa pin posts by id", "bbbbbbb rlocal: uncommitted at seed"]);
  assert.equal(changes.seededUncommitted, true);
  assert.deepEqual(changes.uncommitted, [{ code: " M", path: "apps/api/src/list.ts" }, { code: "??", path: "apps/api/migrations/004.sql" }]);
  assert.match(changes.stat, /1 file changed/);
  assert.match(changes.diff!, /^diff --git a\/apps\/api\/src\/list\.ts/);
  const words = describeChanges(changes);
  assert.match(words, /^Changes: branch pinned-posts at 11111111, started from 33333333 plus the uncommitted work the checkout had then \(carried in as one commit\)\. 1 commit since: aaaaaaa pin posts by id\. 2 uncommitted changes: M apps\/api\/src\/list\.ts; \?\? apps\/api\/migrations\/004\.sql\.$/);
  assert.match(describeDiff(changes), /Against the base \(33333333\), working tree included:\n apps\/api\/src\/list\.ts \| 4/);
  // Output that is not the script's (the command did not run) is not read as "no changes".
  assert.equal(parseChanges("sh: git: not found", WHERE), undefined);
  // A clean tree with no base: said plainly.
  assert.equal(describeChanges(parseChanges("__branch main\n__head aaaaaaaaaaaa bbbb\n__base \n__commits\n__status\n__stat\n\n__end\n", WHERE)!), "Changes: branch main at aaaaaaaa. Nothing uncommitted.");
});

test("ship ships only a commit a check proved, still where the workspace is: no record, a check of uncommitted work, and code that moved since are each refused with the way forward", () => {
  const changes = parseChanges(OUTPUT, WHERE)!;
  const dirty = verifiedOf(changes, WHERE.sandbox.id, new Date("2026-12-05T23:00:00Z"));
  assert.deepEqual([dirty.commit, dirty.tree, dirty.base, dirty.generation, dirty.uncommitted.length], [changes.head, changes.tree, changes.base, 3, 2]);
  assert.match(notShippable(undefined, undefined, "sandbox x"), /No passing railway_check is on record for sandbox x/);
  assert.match(notShippable(dirty, undefined, "sandbox x"), /proved a tree with 2 uncommitted changes \(apps\/api\/src\/list\.ts, apps\/api\/migrations\/004\.sql\): that is not a commit/);
  const clean = { ...dirty, uncommitted: [] };
  assert.equal(notShippable(clean, { head: clean.commit, uncommitted: [] }, "sandbox x"), "");
  assert.match(notShippable(clean, { head: "9".repeat(40), uncommitted: [] }, "sandbox x"), /has moved since the check that passed \(11111111 was verified at 23:00:00 UTC; the branch is now at 99999999\)/);
  assert.match(notShippable(clean, { head: clean.commit, uncommitted: ["a.ts"] }, "sandbox x"), /1 file has changed since/);
  assert.match(notShippable({ ...clean, base: "" }, { head: clean.commit, uncommitted: [] }, "sandbox x"), /no record of the commit it was started from/);
});

const TARGET = { sandboxId: "4aa004c5-b4df-44a2-8b7a-9afeac89ec7d", environmentId: "e34d4020-0000-4000-8000-000000000000", name: "pinned-posts", projectDir: "/work/launchpad" };

test("door A, the remote environment: railway_open prepares the sandbox in one idempotent script (the login-shell guard, this server for the agent inside with the sandbox as its home, the hand-over note) and starts nothing of the host's", () => {
  const note = handoverNote({ sandbox: "pinned-posts (4aa004c5)", asked: "pin a post's title; it's urgent", changes: "Changes: branch pinned-posts at 11111111.", from: "the person's machine", at: "2026-12-05 23:00:00 UTC" });
  assert.match(note, /## What the person asked for\npin a post's title; it's urgent\n/);
  assert.match(note, /## Last check\nNo passing railway_check is on record\./);
  assert.match(note, /edit the code here with your own file tools and shell\. Reach any fork or other sandbox through the railway_\* workspace tools, naming it\. To ship, call railway_ship/);
  const script = prepareScript(TARGET, note);
  assert.ok(script.includes(PROFILE_GUARD));
  assert.ok(script.includes(HANDOVER_PATH));
  assert.match(script, /it'\\''s urgent/, "the note is quoted for the shell");
  assert.doesNotMatch(script, /t3 serve|run-t3\.sh|nohup/, "the host's server is the host's launcher's to start");
  const config = insideServerConfig(TARGET);
  assert.deepEqual(config.env, { RAILWAY_MCP_WORKSPACE: "1", RAILWAY_MCP_INSIDE: TARGET.sandboxId, RAILWAY_MCP_SANDBOX_NAME: "pinned-posts", RAILWAY_MCP_CWD: "/work/launchpad" });
  assert.equal(config.args.at(-1), "/opt/rlocal/mcp/server.ts");
  assert.ok(script.includes(JSON.stringify(config)));
  assert.equal(parsePrepared("__guard added\n__agents claude codex \n"), undefined, "a script that did not reach its end is not read as prepared");
});

test("door A, the remote environment: railway_open's result reports each stage, the exact target for the host, and says plainly what is the person's step and what is not built", () => {
  const cold = parsePrepared("__guard added\n__agents claude codex \n__login ok\n__deps installed\n__server loads\n__registered claude\n__note written\n__host cold\n__repo yes\n__open_done\n")!;
  assert.deepEqual(cold, { guard: "added", agents: ["claude", "codex"], login: true, deps: "installed", serverLoads: true, registered: "claude", note: true, warm: false, repo: true });
  const text = describeOpen(TARGET, cold, { ms: 4200 });
  assert.match(text, /^Sandbox pinned-posts \(4aa004c5\) is prepared to be opened as a remote environment \(4\.2 s\)\. Nothing was copied or converted/);
  assert.match(text, /done {2}login shell: the guard line is now first in \/root\/\.profile, and `sh -l` runs; it finds claude and codex/);
  assert.match(text, /done {2}registered with Claude Code in the sandbox \(user scope\) as railway-dev/);
  assert.match(text, /not on this sandbox's disk yet: the first open downloads and starts it \(43 s measured, 185 MB\)/);
  assert.match(text, /host ssh\.railway-develop\.com, port 2222, user sbx:e34d4020-0000-4000-8000-000000000000:4aa004c5-b4df-44a2-8b7a-9afeac89ec7d\./);
  assert.match(text, /Host sandbox-pinned-posts\n\s+HostName ssh\.railway-develop\.com\n\s+Port 2222\n\s+User sbx:/);
  assert.match(text, /Open the folder \/work\/launchpad there/);
  assert.match(text, /Not built: holding the door open after this conversation ends, the pairing link/);
  const broken = describeOpen(TARGET, { ...cold, guard: "failed", login: false, serverLoads: false, deps: "failed", registered: "no-claude", note: false, warm: true, repo: false }, { ms: 900 });
  assert.match(broken, /is NOT ready to be opened/);
  assert.match(broken, /NOT DONE {2}login shell: the guard line could not be written; `sh -l` fails, so the host's launcher will too/);
  assert.match(broken, /NOT DONE {2}the railway tools for the agent inside: this server does not start there \(its dependency could not be installed\)/);
  assert.match(broken, /NOT DONE {2}not registered: no claude CLI in the sandbox/);
  assert.match(broken, /already on this sandbox's disk: the open is a warm one/);
  assert.match(broken, /not a git repository/);
});

test("the app's sandbox strip shows what changed from the sandbox's own git (branch, commit, commits, uncommitted), and the design says where it is read from", async () => {
  const { appDocument } = await import("../../mcp/app/document.ts");
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const app = appDocument();
  assert.match(app, /data-changes="\$\{esc\(ch\.branch\)\}"/);
  assert.match(app, /changes \|\| synced/, "in workspace mode it takes the place of what was synced from a checkout");
  const design = readFileSync(join(import.meta.dirname, "..", "..", "mcp", "app", "DESIGN.md"), "utf8");
  assert.match(design, /read from the sandbox's own git through its daemon \(`mcp\/changes\.ts`/);
  assert.match(design, /never from a checkout on this machine/);
});

test("what changed: the script, run by a real git in a real repository, reads branch, commit, uncommitted changes and the diff, and writes nothing", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, rmSync, writeFileSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const repo = mkdtempSync(join(tmpdir(), "rlocal-changes-"));
  const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
  try {
    git("init", "-q", "-b", "pinned-posts");
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "first");
    writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
    writeFileSync(join(repo, "new file.sql"), "select 1;\n");
    const index = readFileSync(join(repo, ".git", "index"));
    const ran = spawnSync("sh", ["-c", changesScript({ diff: true })], { cwd: repo, encoding: "utf8" });
    const changes = parseChanges(ran.stdout, { branch: "pinned-posts", generation: 2, applied: 2 })!;
    assert.equal(changes.branch, "pinned-posts");
    assert.equal(changes.head, git("rev-parse", "HEAD").stdout.trim());
    assert.equal(changes.tree, git("rev-parse", "HEAD^{tree}").stdout.trim());
    assert.equal(changes.base, undefined, "no seed record on this machine: no base is claimed");
    assert.deepEqual(changes.uncommitted, [{ code: " M", path: "a.ts" }, { code: "??", path: "new file.sql" }]);
    assert.match(changes.stat, /a\.ts \| 2 \+-/);
    assert.match(changes.diff!, /-export const a = 1;\n\+export const a = 2;/);
    assert.deepEqual(readFileSync(join(repo, ".git", "index")), index, "the index is untouched");
    assert.equal(describeChanges(changes), `Changes: branch pinned-posts at ${changes.head.slice(0, 8)}. 2 uncommitted changes: M a.ts; ?? new file.sql.`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
