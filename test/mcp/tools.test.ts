import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { changesOf, describeChanges, describeDiff, fromFileSaid, verifiedForShip, verifiedOf } from "../../mcp/changes.ts";
import { HANDOVER_PATH, PROFILE_GUARD, describeOpen, handoverNote, insideServerConfig, parsePrepared, prepareScript } from "../../mcp/open.ts";
import { notShippable } from "../../mcp/server.ts";
import { describeEdit, hashOf, nearest, occurrences, refusalHelp } from "../../mcp/workspace.ts";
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

const FACTS = { where: WHERE, branch: "pinned-posts", head: "1".repeat(40), tree: "2".repeat(40), base: "3".repeat(40), seededUncommitted: true, commits: ["aaaaaaa pin posts by id", "bbbbbbb rlocal: uncommitted at seed"], uncommitted: [{ code: " M", path: "apps/api/src/list.ts" }, { code: "??", path: "apps/api/migrations/004.sql" }], stat: " apps/api/src/list.ts | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)", diff: "diff --git a/apps/api/src/list.ts b/apps/api/src/list.ts\n+new" };

test("what changed is read from the sandbox's own git by its daemon: branch, commit, base, commits since, uncommitted changes and the diff, in ONE request outside the build barrier", async () => {
  const asked: Array<{ route: string; body: unknown }> = [];
  const channel = { request: async (route: string, body: Record<string, unknown>) => (asked.push({ route, body }), { ...FACTS, verified: { generation: 3, head: FACTS.head, tree: FACTS.tree, clean: false, uncommitted: ["apps/api/src/list.ts"], at: "2026-12-05T23:30:00.000Z" } }) };
  const changes = await changesOf(channel, { diff: true, paths: ["apps/api"] });
  assert.deepEqual(asked, [{ route: "/git", body: { diff: true, paths: ["apps/api"] } }]);
  assert.deepEqual([changes.branch, changes.head.slice(0, 4), changes.tree.slice(0, 4), changes.base?.slice(0, 4)], ["pinned-posts", "1111", "2222", "3333"]);
  const words = describeChanges(changes);
  assert.match(words, /^Changes: branch pinned-posts at 11111111, started from 33333333 plus the uncommitted work the checkout had then \(carried in as one commit\)\. 1 commit since: aaaaaaa pin posts by id\. 2 uncommitted changes: M apps\/api\/src\/list\.ts; \?\? apps\/api\/migrations\/004\.sql\.$/);
  assert.match(describeDiff(changes), /Against the base \(33333333\), working tree included:\n apps\/api\/src\/list\.ts \| 4/);
  // A workspace with no repository is not "no changes".
  await assert.rejects(changesOf({ request: async () => ({ where: WHERE, branch: "", head: "", tree: "", commits: [], uncommitted: [], stat: "", error: "this workspace holds no git repository" }) }), /holds no git repository/);
  assert.equal(describeChanges({ where: WHERE, branch: "main", head: "a".repeat(40), tree: "b", commits: [], uncommitted: [], stat: "" }), "Changes: branch main at aaaaaaaa. Nothing uncommitted.");
  // Ship goes by the DAEMON's record whenever the sandbox answers: a file on this machine never outranks it, however new, and never stands in for a record the daemon does not have.
  const kept = verifiedOf(changes, WHERE.sandbox.id, new Date("2026-12-05T23:00:00Z"));
  assert.equal(verifiedForShip(changes, WHERE.sandbox.id, kept)?.at, "2026-12-05T23:30:00.000Z");
  assert.deepEqual(verifiedForShip(changes, WHERE.sandbox.id, kept)?.uncommitted, ["apps/api/src/list.ts"]);
  assert.equal(verifiedForShip(changes, WHERE.sandbox.id, { ...kept, at: "2026-12-05T23:45:00.000Z" })?.at, "2026-12-05T23:30:00.000Z", "a newer file here does not outrank the daemon");
  assert.equal(verifiedForShip(changes, WHERE.sandbox.id, kept)?.fromFile, undefined);
  assert.equal(verifiedForShip({ ...changes, verified: undefined }, WHERE.sandbox.id, kept), undefined, "the daemon answers and has no record: there is none");
  // Only when the sandbox cannot be asked is this machine's copy read, and the answer says that is what it is.
  const copy = verifiedForShip(undefined, WHERE.sandbox.id, kept);
  assert.deepEqual(copy, { ...kept, fromFile: true });
  assert.equal(fromFileSaid(copy, "Sandbox 7e2d0001"), "Sandbox 7e2d0001 could not be asked about its repository, so what was verified is read from this machine's copy of its daemon's record (the check that passed at 2026-12-05 23:00:00 UTC on generation 3): it is not the sandbox's own answer now.");
  assert.equal(fromFileSaid(verifiedForShip(changes, WHERE.sandbox.id, kept), "Sandbox x"), "");
  assert.equal(verifiedForShip(undefined, WHERE.sandbox.id, undefined), undefined);
});

test("ship ships only a commit a check proved, still where the workspace is: no record, a check of uncommitted work, and code that moved since are each refused with the way forward", () => {
  const changes = FACTS;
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
  assert.match(note, /## Last check\nNo passing railway_check is on record\. \(As read at 2026-12-05 23:00:00 UTC, when this note was written\.\)/);
  // The last check in the note is a copy, and says so with when it was read.
  assert.match(handoverNote({ sandbox: "pinned-posts (4aa004c5)", check: "railway_check passed at 2026-12-05 22:58:10 UTC on generation 4: commit 11111111.", from: "the person's machine", at: "2026-12-05 23:00:00 UTC" }), /## Last check\nrailway_check passed at 2026-12-05 22:58:10 UTC on generation 4: commit 11111111\.\n\(A copy of the last verified record as it was read at 2026-12-05 23:00:00 UTC, when this note was written: the note is not updated afterwards\. railway_status and railway_check say what holds now\.\)\n/);
  assert.match(note, /edit the code here with your own file tools and shell\. Reach any fork or other sandbox through the railway_\* workspace tools, naming it\. To ship, call railway_ship/);
  const script = prepareScript(TARGET, note);
  assert.ok(script.includes(PROFILE_GUARD));
  assert.ok(script.includes(HANDOVER_PATH));
  assert.match(script, /it'\\''s urgent/, "the note is quoted for the shell");
  assert.doesNotMatch(script, /t3 serve|run-t3\.sh|nohup/, "the host's server is the host's launcher's to start");
  const config = insideServerConfig(TARGET);
  assert.deepEqual(config.env, { RAILWAY_MCP_INSIDE: TARGET.sandboxId, RAILWAY_MCP_SANDBOX_NAME: "pinned-posts", RAILWAY_MCP_CWD: "/work/launchpad" });
  assert.equal(config.args.at(-1), "/opt/rlocal/mcp/server.ts");
  assert.ok(script.includes(JSON.stringify(config)));
  assert.equal(parsePrepared("__guard added\n__agents claude codex \n"), undefined, "a script that did not reach its end is not read as prepared");
});

test("door A, the remote environment: railway_open's result reports each stage, the exact target for the host, and says plainly what is the person's step and what is not built", () => {
  const cold = parsePrepared("__guard added\n__agents claude codex \n__login ok\n__deps installed\n__server loads\n__registered claude\n__note written\n__host cold\n__repo yes\n__open_done\n")!;
  assert.deepEqual(cold, { guard: "added", agents: ["claude", "codex"], login: true, deps: "installed", serverLoads: true, registered: "claude", note: true, warm: false, repo: true });
  const text = describeOpen(TARGET, cold, { ms: 4200 });
  assert.match(text, /^Sandbox pinned-posts \(4aa004c5\) is prepared to be opened as a remote environment \(4\.2 s\)\. Nothing was copied or converted/);
  assert.match(text, /done {2}login shell: the lines the host's launcher needs \(the settle of a copy \(it does nothing where the disk is this sandbox's own\), IS_SANDBOX=1 and T3CODE_SERVER_BROWSER_SANDBOX=0 \(a turn as root is refused without the first\), then the guard line\) are now first in \/root\/\.profile; `sh -l` runs; it finds claude and codex/);
  assert.match(describeOpen(TARGET, { ...cold, guard: "present", bashFile: "/root/.bash_profile" }, { ms: 1 }), /are already first in \/root\/\.profile, and in \/root\/\.bash_profile, which a login bash reads INSTEAD of \.profile; `sh -l` runs/);
  assert.match(text, /done {2}registered with Claude Code in the sandbox \(user scope\) as railway-dev/);
  assert.match(text, /not on this sandbox's disk yet: the first open downloads and starts it \(43 s measured, 185 MB\)/);
  assert.match(text, /host ssh\.railway-develop\.com, port 2222, user sbx:e34d4020-0000-4000-8000-000000000000:4aa004c5-b4df-44a2-8b7a-9afeac89ec7d\./);
  assert.match(text, /Host sandbox-pinned-posts\n\s+HostName ssh\.railway-develop\.com\n\s+Port 2222\n\s+User sbx:/);
  assert.match(text, /Open the folder \/work\/launchpad there/);
  assert.match(text, /Not built: holding the door open after this conversation ends, the pairing link/);
  const broken = describeOpen(TARGET, { ...cold, guard: "failed", login: false, serverLoads: false, deps: "failed", registered: "no-claude", note: false, warm: true, repo: false }, { ms: 900 });
  assert.match(broken, /is NOT ready to be opened/);
  assert.match(broken, /NOT DONE {2}login shell: the lines the host's launcher needs could not be written to \/root\/\.profile: a host's server started through it lacks IS_SANDBOX=1, and a turn as root is refused; `sh -l` fails, so the host's launcher will too/);
  assert.match(broken, /NOT DONE {2}the railway tools for the agent inside: this server does NOT start there and its dependency could not be installed/);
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
  assert.match(app, /volumes \+ changes \+/, "it is the one line about the code: nothing is said of a checkout synced in");
  assert.doesNotMatch(app, /data-synced|data-following|sandbox\.synced|sandbox\.following/);
  const design = readFileSync(join(import.meta.dirname, "..", "..", "mcp", "app", "DESIGN.md"), "utf8");
  assert.match(design, /read from the sandbox's own git through its daemon \(`mcp\/changes\.ts`/);
  assert.match(design, /never from a checkout on this machine/);
});

test("the seven edits a real thread had refused (old indented two spaces deeper than the file): six now land on the file's own text, in the one place they match, with new shifted the same way; the one whose lines are shifted unevenly is still refused", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { whitespaceMatch } = await import("../../mcp/workspace.ts");
  const root = join(import.meta.dirname, "..", "..");
  const file = readFileSync(join(root, "launchpad", "apps", "api", "src", "index.ts"), "utf8");
  const refused = readFileSync(join(root, "test", "probe", "runs", "haiku-local-r1-1.trace.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { refused?: boolean; arguments?: { edits?: Array<{ path: string; old: string; new: string }> } }).filter(row => row.refused && row.arguments?.edits?.length).map(row => row.arguments!.edits![0]!);
  assert.equal(refused.length, 7, "the trace's seven refused edits");
  const outcomes = refused.map(edit => {
    assert.equal(file.includes(edit.old), false, "each was refused because old is not in the file as typed");
    return whitespaceMatch(file, edit.old, edit.new);
  });
  assert.deepEqual(outcomes.map(Boolean), [true, true, true, true, true, false, true]);
  for (const fixed of outcomes.filter(Boolean)) {
    assert.equal(file.split(fixed!.old).length, 2, "the corrected old is in the file exactly once");
    assert.match(fixed!.how, /^old was indented 2 spaces deeper than the file; new was shifted by the same$/);
    const after = file.replace(fixed!.old, fixed!.new);
    // The lines the model added sit at the file's own indentation, not two spaces deeper.
    assert.match(after, /\n    if \(b && c === "pin" && method === "POST"\) return pinPost|\n    if \(method === "GET" && c === "pinned"\) \{/);
    assert.doesNotMatch(after, /\n      if \(b && c === "pin" && method === "POST"\)/);
  }
  assert.deepEqual([outcomes[0]!.from, outcomes[0]!.to], [540, 545]);
});

test("a whitespace-only mismatch is tolerated only when it is certain: one place, whole lines, one constant shift; and the edit stays compare-and-replace, all or none, and says what it did", async () => {
  const { whitespaceMatch } = await import("../../mcp/workspace.ts");
  const file = "function a() {\n\treturn 1;\n}\n\nfunction b() {\n\treturn 1;\n}\n";
  assert.equal(whitespaceMatch(file, "  return 1;", "  return 2;"), undefined, "two places: never guessed");
  assert.deepEqual(whitespaceMatch("if (x) {\n    y();\n}\n", "if (x) {\n    y();   \n}", "if (x) {\n    z();\n}"), { old: "if (x) {\n    y();\n}", new: "if (x) {\n    z();\n}", from: 1, to: 3, how: "old differed from the file only in whitespace at line ends" });
  assert.equal(whitespaceMatch("  a();\n  b();\n", "a();\nb();", "a();\nc();")?.new, "  a();\n  c();", "shallower than the file: new is indented to match");
  assert.equal(whitespaceMatch("\ta();\n", "    a();", "    b();"), undefined, "tabs against spaces is not a constant shift");
  assert.equal(whitespaceMatch("  a();\n", "    a();", "b();"), undefined, "a new that cannot be shifted back is not guessed");
  assert.equal(whitespaceMatch("const total = a + b;\n", "a + b", "a - b"), undefined, "a fragment of a line is not a whitespace difference");
  assert.equal(whitespaceMatch("x\n", "\n\n", "y"), undefined);

  // Through the tools: one corrected, one exact, applied together; a second operation that fails still fails the whole call.
  const { StandInDaemon } = await import("./daemon.ts");
  const server = await import("../../mcp/server.ts");
  const daemon = new StandInDaemon({ "apps/api/src/a.ts": "export function a() {\n  if (x) {\n    return 1;\n  }\n}\n", "apps/web/b.ts": "export const b = 1;\n" });
  process.env.RAILWAY_MCP_WORKSPACE = "1";
  process.env.RAILWAY_MCP_SKILL = "0";
  server.setWorkspaceChannels(() => daemon);
  const say = async (tool: string, input: Record<string, unknown>) => ((await server.callTool(tool, input)) as { content: Array<{ text: string }>; isError?: boolean });
  // The hash the agent holds of a file: what its last read or its last edit's result printed.
  const A = "apps/api/src/a.ts", B = "apps/web/b.ts";
  const held = (path: string): string => hashOf(daemon.files.get(path)!);
  try {
    const failed = await say("railway_edit", { edits: [{ path: A, old: "      if (x) {\n        return 1;\n      }", new: "      if (x) {\n        return 2;\n      }", hash: held(A) }, { path: B, old: "not there at all", new: "x", hash: held(B) }] });
    assert.equal(failed.isError, true);
    assert.match(failed.content[0]!.text, /Nothing was changed \(all or none\): operation 2 of 2 \(apps\/web\/b\.ts\) was refused/);
    assert.match(daemon.files.get("apps/api/src/a.ts")!, /return 1;/, "the corrected first operation was not applied on its own");
    const landed = await say("railway_edit", { edits: [{ path: A, old: "      if (x) {\n        return 1;\n      }", new: "      if (x) {\n        return 2;\n      }", hash: held(A) }, { path: B, old: "b = 1", new: "b = 2", hash: held(B) }] });
    assert.notEqual(landed.isError, true);
    assert.match(landed.content[0]!.text, /Changed 2 files/);
    assert.match(landed.content[0]!.text, /Operation 1 \(apps\/api\/src\/a\.ts\): old matched lines 2-4 once whitespace was set aside, in that one place only \(old was indented 4 spaces deeper than the file; new was shifted by the same\)\. It was applied to the file's own text there\./);
    assert.equal(daemon.files.get("apps/api/src/a.ts"), "export function a() {\n  if (x) {\n    return 2;\n  }\n}\n");
    assert.equal(daemon.files.get("apps/web/b.ts"), "export const b = 2;\n");
    // The same inside railway_run: the corrected edit goes first, the command runs once.
    const ran = await say("railway_run", { command: "true", edits: [{ path: A, old: "        return 2;", new: "        return 3;", hash: held(A) }] });
    assert.match(ran.content[0]!.text, /exit 0[\s\S]*Operation 1 \(apps\/api\/src\/a\.ts\): old matched lines 3 once whitespace was set aside/);
    assert.match(daemon.files.get("apps/api/src/a.ts")!, /\n    return 3;\n/);
    assert.equal(daemon.requests.filter(request => request.route === "/run" && !request.body.edit?.operations?.some?.((op: { hash?: string }) => !op.hash)).length >= 1, true);
    // The file changed between the refusal's read and the retry: the retry carries the CALLER's hash, never that read's, and is refused as stale, not applied blindly.
    const original = daemon.request.bind(daemon);
    daemon.request = async (route: string, body: Record<string, unknown>) => {
      const reply = await original(route, body);
      if (route === "/read") daemon.nativeWrite("apps/api/src/a.ts", "export function a() {\n  if (x) {\n    return 3;\n  }\n}\n// someone else\n");
      return reply;
    };
    const raced = await say("railway_edit", { path: A, old: "        return 3;", new: "        return 4;", hash: held(A) });
    assert.equal(raced.isError, true);
    assert.match(raced.content[0]!.text, /the file is not what the hash names/);
    assert.match(daemon.files.get("apps/api/src/a.ts")!, /return 3;[\s\S]*someone else/);
  } finally {
    server.setWorkspaceChannels(undefined);
    delete process.env.RAILWAY_MCP_WORKSPACE;
    delete process.env.RAILWAY_MCP_SKILL;
  }
});

test("verify the page a person would open, not only the API behind it: the check requests each public service's root and the named pages, and a page that answers 5xx leads the result and fails it", async () => {
  const { describePages, describeSeen, pagesFor, requestPages } = await import("../../mcp/pages.ts");
  const previews = [{ name: "web", url: "https://web-x.example" }, { name: "api", url: "https://api-x.example/" }];
  assert.deepEqual(pagesFor(previews, undefined).map(page => page.url), ["https://web-x.example/", "https://api-x.example/"]);
  assert.deepEqual(pagesFor(previews, ["/u/ada", "web:/settings", "not a path", "/"]).map(page => `${page.service} ${page.url}`), ["web https://web-x.example/", "api https://api-x.example/", "web https://web-x.example/u/ada", "api https://api-x.example/u/ada", "web https://web-x.example/settings"]);
  // The real case: the profile page answers 500 while the API and the roots answer 200.
  const asked: string[] = [];
  const fetcher = (async (url: string, init: { redirect?: string }) => {
    asked.push(`${init.redirect} ${url}`);
    if (url.endsWith("timeout")) throw new Error("The operation was aborted due to timeout");
    return new Response("x", { status: url.startsWith("https://web-x.example/u/") ? 500 : url.includes("api-x") && url.endsWith("/u/ada") ? 404 : 200, headers: { "X-Rlocal-Generation": "7" } });
  }) as unknown as typeof fetch;
  const results = await requestPages(pagesFor(previews, ["/u/ada"]), { fetcher });
  assert.deepEqual(results.map(result => [result.service, result.status, result.generation]), [["web", 200, "7"], ["api", 200, "7"], ["web", 500, "7"], ["api", 404, "7"]]);
  assert.ok(asked.every(line => line.startsWith("manual ")), "no redirect is followed: the status is the page's own");
  const said = describePages(results);
  assert.equal(said.failed, true);
  assert.match(said.text, /^A PAGE A PERSON WOULD OPEN FAILS: https:\/\/web-x\.example\/u\/ada answered 500\. The wiring passing does not make that page work, and neither does the API behind it answering: read railway_logs for web/);
  assert.match(said.text, /\n {2}500 web https:\/\/web-x\.example\/u\/ada\n {2}404 api https:\/\/api-x\.example\/u\/ada/);
  const fine = describePages(await requestPages(pagesFor(previews, undefined), { fetcher }));
  assert.equal(fine.failed, false);
  assert.match(fine.text, /^Pages requested as a browser would \(none answered 5xx\):/);
  assert.match(fine.text, /Only each service's root was requested\. If your change shows on another page, name it: railway_check pages=\["\/the\/path"\]\./);
  const silent = describePages(await requestPages([{ service: "web", url: "https://web-x.example/timeout" }], { fetcher }));
  assert.deepEqual([silent.failed, /NO ANSWER web https:\/\/web-x\.example\/timeout/.test(silent.text)], [true, true]);
  assert.deepEqual(describePages([]), { text: "", failed: false });
  // What the router itself counted on the live generation, when the daemon reports it; nothing is said when it does not.
  assert.equal(describeSeen(undefined), "");
  assert.equal(describeSeen({ generation: 7, errors: [{ path: "/health", status: 404, count: 2 }] }), "");
  assert.match(describeSeen({ generation: 7, errors: [{ service: "web", method: "GET", path: "/u/ada", status: 500, count: 3 }] }), /^REQUESTS FAILED on generation 7, by the sandbox's own router's count: GET web \/u\/ada answered 500 \(3 times\)\./);
  const { describeRun } = await import("../../mcp/workspace.ts");
  assert.match(describeRun({ where: { branch: "b", generation: 7, applied: 7 }, exitCode: 0, output: "ok", ranOn: 7, seen: { generation: 7, errors: [{ service: "web", path: "/u/ada", status: 500, count: 1 }] } }), /exit 0, on generation 7\.\nok\nREQUESTS FAILED on generation 7, by the sandbox's own router's count: GET web \/u\/ada answered 500 \(1 time\)\. Look before you report\./);
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  assert.match(readFileSync(join(import.meta.dirname, "..", "..", "mcp", "skill", "railway", "SKILL.md"), "utf8"), /Verify the page a person would open, not only the API behind it/);
});

test("keep one: what is said of each deleted fork's work is what rlocal said when it destroyed it; a fork it said nothing of is claimed for nothing", async () => {
  const { describeKeep, exportsSaid } = await import("../../mcp/workspace.ts");
  const forks = [
    { id: "aaaaaaaa-0000-4000-8000-000000000001", label: "try-1", name: "launchpad-a1" },
    { id: "bbbbbbbb-0000-4000-8000-000000000002", label: "try-3", name: "launchpad-b2" },
    { id: "cccccccc-0000-4000-8000-000000000003", label: "old", name: null },
  ];
  const output = [
    "\u001b[32m✓\u001b[0m work of sandbox \u001b[1mlaunchpad-a1\u001b[0m is in this repository \u001b[2mas of its generation 4: refs/remotes/rlocal-aaaaaaaa/launchpad-a1\u001b[0m",
    "! work of sandbox launchpad-b2 could NOT be brought into this repository (the sandbox could not list or bundle its work)",
    "✓ kept fork try-2",
  ].join("\n");
  const said = exportsSaid(output, forks);
  assert.deepEqual(said, [
    { label: "try-1", branch: "rlocal-aaaaaaaa/launchpad-a1", exported: true },
    { label: "try-3", branch: "rlocal-bbbbbbbb/launchpad-b2", exported: false },
    { label: "old" },
  ]);
  const mixed = describeKeep({ fork: "try-2" }, { name: "base", idleMinutes: 60 }, said, false);
  assert.match(mixed, /made the old way/);
  const all = describeKeep({ fork: "try-2" }, { name: "base", idleMinutes: 60 }, said.slice(0, 2), false);
  assert.match(all, /In your repository as branches: rlocal-aaaaaaaa\/launchpad-a1\. NOT in your repository: the work of try-3 could not be exported before the delete\./);
  assert.match(describeKeep({ fork: "try-2" }, { name: "base", idleMinutes: 60 }, said.slice(0, 1), false), /Their work is in your repository as branches: rlocal-aaaaaaaa\/launchpad-a1\./);
  assert.match(all, /Not everything in try-3 could be verified as exported/);
  assert.doesNotMatch(describeKeep({ fork: "try-2" }, { name: "base", idleMinutes: 60 }, said.slice(0, 1), false), /Not everything/);
});

test("local copy behind the sandbox: an edit's result names the files on this machine that are now old; status lists them; nothing is said of files this machine does not hold", async () => {
  const { behindAfterEdit, behindInStatus, pathsOf, statPaths } = await import("../../mcp/workspace.ts");
  assert.deepEqual(pathsOf({ path: "a.ts" }), ["a.ts"]);
  assert.deepEqual(pathsOf({ edits: [{ path: "a.ts", old: "x", new: "y" }, { path: "a.ts", old: "p", new: "q" }, { path: "b.ts", rename_to: "c.ts" }], files: [{ path: "d.ts", content: "" }] }), ["d.ts", "a.ts", "b.ts", "c.ts"]);
  assert.deepEqual(statPaths(" apps/api/src/index.ts | 12 ++++++------\n apps/web/views.js      |  3 ++-\n .../deep/shortened.ts  |  1 +\n old.ts => new.ts       |  0\n 3 files changed, 9 insertions(+), 7 deletions(-)"), ["apps/api/src/index.ts", "apps/web/views.js"]);
  assert.equal(behindAfterEdit([], ["x.ts"]), "");
  assert.equal(behindInStatus([]), "");
  const one = behindAfterEdit(["apps/web/views.js"], ["apps/web/views.js"]);
  // Fourth round: the old copy is not an invitation to bring it up to date by hand (seen in two real threads). The note says
  // where the work is and how it leaves; the branch only when the workspace has one to give.
  assert.equal(one, "On this machine apps/web/views.js is now OLD: the copy here is the code as it was when the sandbox was created, and it stays so. Do not write the change here: the work is in the sandbox. Read it with railway_read or railway_search, not from disk.");
  assert.equal(behindAfterEdit(["apps/web/views.js"], ["apps/web/views.js"], "launchpad-063a"), "On this machine apps/web/views.js is now OLD: the copy here is the code as it was when the sandbox was created, and it stays so. Do not write the change here: the work is in the sandbox, on branch launchpad-063a, and leaves it by railway_ship (when the person says so). Read it with railway_read or railway_search, not from disk.");
  assert.doesNotMatch(one, /nothing updates it|branch|railway_ship/);
  assert.match(behindInStatus(["a.ts"], "launchpad-063a"), /a read from disk shows the old code\. Do not write the changes here: the work is in the sandbox, on branch launchpad-063a, and leaves it by railway_ship \(when the person says so\)\.$/);
  assert.match(behindAfterEdit(["a.ts", "b.ts"], ["a.ts", "b.ts", "c.ts"]), /a\.ts, b\.ts are now OLD[\s\S]*Read them with railway_read[\s\S]*\(1 other file here is old too: railway_status lists them\)/);
  assert.match(behindInStatus(["a.ts", "b.ts"]), /2 files have changed in the sandbox since, so on this machine they are OLD: a\.ts, b\.ts\. Read them with railway_read or railway_search; a read from disk shows the old code\. Do not write the changes here: the work is in the sandbox\.$/);

  // A sandbox that removed itself when idle: its disk is captured (the client asks for that at every create), and resume= is the way back to it.
  const { idledOut } = await import("../../mcp/workspace.ts");
  // The only idle figure the code holds is the one this server asks for at a create: it is said as that, never as the sandbox's own; how long a capture is kept is said as a reading.
  assert.equal(idledOut({ id: "9e40e670-a3b6-4070-9afd-bbdd0fc28a0a" }, 45), 'Sandbox 9e40e670-a3b6-4070-9afd-bbdd0fc28a0a no longer exists: a sandbox removes itself when idle (this server asks for 45 idle minutes when it creates one), with the data forks it held. Nothing is running. The platform captures its disk when it removes it (code and uncommitted work, kept for a limited time (7 days by rlocal\'s reading)): railway_up target="sandbox" resume="9e40e670-a3b6-4070-9afd-bbdd0fc28a0a" carries on from it, on a fresh fork of the data (railway_status then says what it resumed from). Without resume, railway_up target="sandbox" makes a new one from this checkout.');
  // railway_down's description says before the delete what its result says after it: the work is exported first.
  const source = (await import("node:fs")).readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(source, /Its work is exported first to the person's repository as branches \(uncommitted work as a snapshot commit beside each\); if that could not be verified the result says so\./);
  assert.match(source, /A sandbox removes itself when idle \(this server asks for \$\{idleAsked\(\)\} idle minutes when it creates one\); the platform captures its disk then \(code and uncommitted work, \$\{CAPTURE_KEPT\}\), and railway_up resume="<its name>" carries on from it\./);
  assert.doesNotMatch(source, /two hours|two idle hours|kept 7 days/);

  // Through the server: a checkout that holds one of the two edited files.
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { StandInDaemon } = await import("./daemon.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-behind-")));
  mkdirSync(join(root, ".railway"), { recursive: true });
  mkdirSync(join(root, "svc/behind"), { recursive: true });
  writeFileSync(join(root, ".railway/railway.ts"), "export default {};\n");
  writeFileSync(join(root, "svc/behind/held.ts"), "export const title = 'Launchpad';\n");
  const daemon = new StandInDaemon({ "svc/behind/held.ts": "export const title = 'Launchpad';\n", "svc/behind/absent.tsx": "export const title = 'Launchpad';\n" });
  process.env.RAILWAY_MCP_WORKSPACE = "1";
  const server = await import("../../mcp/server.ts");
  server.setWorkspaceChannels(() => daemon);
  try {
    const said = async (tool: string, input: Record<string, unknown>): Promise<string> => (await server.callTool(tool, { cwd: root, ...input })).content[0]!.text;
    const edited = await said("railway_edit", { target: "sandbox", edits: [{ path: "svc/behind/held.ts", old: "'Launchpad'", new: "'Pinned'", hash: hashOf(daemon.files.get("svc/behind/held.ts")!) }, { path: "svc/behind/absent.tsx", old: "'Launchpad'", new: "'Pinned'", hash: hashOf(daemon.files.get("svc/behind/absent.tsx")!) }] });
    assert.match(edited, /Changed 2 files in the sandbox/);
    assert.match(edited, /\nOn this machine svc\/behind\/held\.ts is now OLD/);
    assert.doesNotMatch(edited, /absent\.tsx is now OLD|absent\.tsx are now OLD/);
    // Nothing on this machine was written.
    assert.equal(readFileSync(join(root, "svc/behind/held.ts"), "utf8"), "export const title = 'Launchpad';\n");
    // A refused edit changes nothing, so nothing is called old; an edit with no target here (the local workspace) says nothing either.
    const refused = await said("railway_edit", { target: "sandbox", path: "svc/behind/held.ts", old: "not there", new: "x", hash: hashOf(daemon.files.get("svc/behind/held.ts")!) });
    assert.doesNotMatch(refused, /now OLD/);
    assert.doesNotMatch(await said("railway_edit", { path: "svc/behind/held.ts", old: "'Pinned'", new: "'Again'", hash: hashOf(daemon.files.get("svc/behind/held.ts")!) }), /now OLD/);
  } finally {
    delete process.env.RAILWAY_MCP_WORKSPACE;
    server.setWorkspaceChannels(undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("an edit's result shows what it made: the daemon's `after` regions with the file's line numbers, a cut said, the rest counted; none sent, none shown; the local-copy line still follows", async () => {
  const { describeAfter, describeEdit, describeRun } = await import("../../mcp/workspace.ts");
  assert.equal(describeAfter(undefined), "");
  assert.equal(describeAfter([]), "");
  const one = describeAfter([{ path: "a.ts", from: 7, to: 9, text: "const a = 1;\n  const title = 'Pinned';\nexport { a };" }]);
  assert.equal(one, "As the file now stands (read back from what was written, so there is no need to read it again):\n--- a.ts, lines 7-9 ---\n7: const a = 1;\n8:   const title = 'Pinned';\n9: export { a };");
  assert.match(describeAfter([{ path: "long.ts", from: 1, to: 40, text: "x\n".repeat(40), cut: 12 }]), /40: x\n\(12 more lines of this region not shown\)$/);
  // Regions past the budget are counted, never silently dropped; the first is always shown.
  const big = Array.from({ length: 5 }, (_, index) => ({ path: `f${index}.ts`, from: 1, to: 40, text: `${"y".repeat(70)}\n`.repeat(40) }));
  const many = describeAfter(big);
  assert.match(many, /--- f0\.ts, lines 1-40 ---/);
  assert.match(many, /--- f1\.ts/);
  assert.doesNotMatch(many, /--- f4\.ts/);
  assert.match(many, /\((\d) more edited regions? not shown: railway_read shows (it|them)\)$/);
  const where = { root: "/work/x", sandbox: { id: "4aa004c5-0000-0000-0000-000000000000" }, generation: 2, applied: 1 } as never;
  const operations = [{ op: "replace" as const, path: "a.ts", old: "x", new: "y" }];
  assert.match(describeEdit({ where, ok: true, generation: 2, rebuilds: ["api"], after: [{ path: "a.ts", from: 3, to: 3, text: "y" }] }, operations), /That is generation 2\. Rebuilding api[^\n]*\nAs the file now stands[^\n]*\n--- a\.ts, lines 3-3 ---\n3: y$/);
  assert.doesNotMatch(describeEdit({ where, ok: true, generation: 2 }, operations), /As the file/);
  assert.match(describeRun({ where, output: "ok", exitCode: 0, ranOn: 2, edit: { where, ok: true, generation: 2, after: [{ path: "a.ts", from: 3, to: 3, text: "y" }] } } as never), /\nok\nAs the file now stands[^\n]*\n--- a\.ts, lines 3-3 ---\n3: y/);

  // Through the server, with a daemon that answers as the real one does now.
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { StandInDaemon } = await import("./daemon.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-after-")));
  mkdirSync(join(root, ".railway"), { recursive: true });
  mkdirSync(join(root, "svc/after"), { recursive: true });
  writeFileSync(join(root, ".railway/railway.ts"), "export default {};\n");
  writeFileSync(join(root, "svc/after/shown.ts"), "one\ntwo\nthree\n");
  const daemon = new StandInDaemon({ "svc/after/shown.ts": "one\ntwo\nthree\n" });
  const channel = {
    request: async (route: string, body: Record<string, unknown>) => {
      const reply = (await daemon.request(route, body)) as Record<string, unknown>;
      return route === "/edit" && reply.ok ? { ...reply, after: [{ path: "svc/after/shown.ts", from: 1, to: 3, text: daemon.files.get("svc/after/shown.ts")!.trimEnd() }] } : reply;
    },
  };
  process.env.RAILWAY_MCP_WORKSPACE = "1";
  const server = await import("../../mcp/server.ts");
  server.setWorkspaceChannels(() => channel as never);
  try {
    const edited = (await server.callTool("railway_edit", { cwd: root, target: "sandbox", edits: [{ path: "svc/after/shown.ts", old: "two", new: "TWO", hash: hashOf(daemon.files.get("svc/after/shown.ts")!) }] })).content[0]!.text;
    assert.match(edited, /As the file now stands[^\n]*\n--- svc\/after\/shown\.ts, lines 1-3 ---\n1: one\n2: TWO\n3: three\nOn this machine svc\/after\/shown\.ts is now OLD/);
  } finally {
    delete process.env.RAILWAY_MCP_WORKSPACE;
    server.setWorkspaceChannels(undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("railway_open and the sandbox's lifetime: the host's server found running is registered with the daemon and said; not running, or not registered, is said NOT DONE with what follows", async () => {
  const { describeHostRegistration, HOST_RUNTIME } = await import("../../mcp/open.ts");
  const target = { sandboxId: "052f4c33-255f-4150-818a-13ade27709bd", environmentId: "env-1", name: "pinned", projectDir: "/work/launchpad" };
  const script = prepareScript(target, "note");
  assert.ok(script.includes(HOST_RUNTIME) && /kill -0 "\$SP"/.test(script), "the script reads the host's own runtime file and checks the pid is alive");
  const lines = "__guard present\n__agents claude \n__login ok\n__deps present\n__server loads\n__registered claude\n__note written\n__host warm\n";
  const none = parsePrepared(`${lines}__serving none\n__repo yes\n__open_done\n`)!;
  const up = parsePrepared(`${lines}__serving 4312\n__repo yes\n__open_done\n`)!;
  assert.equal(none.serving, undefined);
  assert.equal(up.serving, 4312);
  assert.equal(parsePrepared(`${lines}__repo yes\n__open_done\n`)!.serving, undefined, "an older script's output has no such line");
  assert.match(describeHostRegistration(none, undefined), /^ {2}NOT DONE {2}the host's server is not running in the sandbox yet[\s\S]*can idle out under it\. Call railway_open again once the environment has been added/);
  assert.match(describeHostRegistration(up, { pid: 4312, providers: ["claude"] }), /^ {2}done {2}the host's server \(pid 4312\) is registered with this sandbox's daemon: commands in the agent's shell and claude processes at work under it count as work in hand/);
  assert.match(describeHostRegistration(up, { failed: "the daemon did not find that process" }), /^ {2}NOT DONE {2}the host's server is running \(pid 4312\) but could not be registered[^\n]*\(the daemon did not find that process\)/);
  assert.match(describeHostRegistration(up, undefined), /NOT DONE[^\n]*\(no daemon to ask\)/);
  assert.match(describeOpen(target, up, { ms: 1000 }, { pid: 4312, providers: ["claude"] }), /\n {2}done {2}the host's server \(pid 4312\) is registered/);
  assert.match(describeOpen(target, none, { ms: 1000 }), /\n {2}NOT DONE {2}the host's server is not running/);
});

test("railway_sweep: candidates as names, as commands, or as { edits, command } per fork; each row names the generation it ran on and what was edited there", async () => {
  const { sweepCandidates, describeSweep } = await import("../../mcp/fanout.ts");
  assert.deepEqual(sweepCandidates(["a", "b"], "try {candidate}"), [{ name: "a", command: "try a" }, { name: "b", command: "try b" }]);
  assert.deepEqual(sweepCandidates({ a: "one", b: "two" }, ""), [{ name: "a", command: "one" }, { name: "b", command: "two" }]);
  const edits = [{ path: "apps/api/src/index.ts", old: "x", new: "y" }];
  // n ways in one call: n edits, one command each; a candidate with no command of its own takes the shared one.
  assert.deepEqual(sweepCandidates({ index: { edits, command: "bench index" }, cache: { edits }, plain: {} }, "bench {candidate}"), [{ name: "index", command: "bench index", edits }, { name: "cache", command: "bench cache", edits }, { name: "plain", command: "bench plain" }]);
  assert.throws(() => sweepCandidates({ a: { edits } }, ""), /Every candidate needs a command: its own, or the shared command/);
  assert.throws(() => sweepCandidates(["a", "b"], "same"), /name -> \{ edits, command \}/);
  assert.throws(() => sweepCandidates(undefined, "x"), /candidates is required/);
  assert.throws(() => sweepCandidates({}, "x"), /empty/);
  const at = "2026-12-06T00:00:00.000Z";
  const row = (fork: string, candidate: string, more: object) => ({ fork, sandbox: `id-${fork}`, result: { candidate, verdict: "pass" as const, label: "Passed", exitCode: 0, ms: 10, at }, ...more });
  const said = describeSweep({ at, service: "api", command: "bench", wallMs: 1000, sumMs: 20, rows: [row("sweep-1", "index", { generation: 5, edited: ["apps/api/src/index.ts"] }), row("sweep-2", "plain", { generation: 4 })] }).join("\n");
  assert.match(said, /PASS  index +fork sweep-1  on generation 5 \(its edit: apps\/api\/src\/index\.ts\)  Passed \(exit 0, 10 ms\)/);
  assert.match(said, /PASS  plain +fork sweep-2  on generation 4  Passed/);
  assert.match(said, /a candidate with edits was edited in its own fork, built there, and only then run\. Forks count their generations separately/);
  // Forks made the old way have no daemon and no generation: nothing is said of one.
  assert.doesNotMatch(describeSweep({ at, service: "api", command: "bench", wallMs: 1, sumMs: 1, rows: [row("f", "a", {})] }).join("\n"), /generation/);
});

test("railway_logs after the barrier: the first line names the generation the lines belong to; a failed or unfinished build says the lines are NOT the latest edit's", async () => {
  const { logsLead } = await import("../../mcp/workspace.ts");
  const where = (generation: number, applied: number) => ({ root: "/work/x", sandbox: { id: "4aa004c5-0000-0000-0000-000000000000", name: "pinned" }, branch: "pinned", generation, applied }) as never;
  assert.match(logsLead({ where: where(4, 4) }), /^In sandbox pinned \(4aa004c5\), branch pinned, generation 4 \(live\)\. Every edit saved before this call was built and started first: the lines below are from the containers running generation 4 /);
  const failed = logsLead({ where: where(5, 4), buildFailed: { generation: 5, service: "api", lines: ["a", "error TS2304: Cannot find name 'x'."] } });
  assert.match(failed, /Generation 5 FAILED TO BUILD \(api\), so nothing runs it: the lines below are generation 4's, the last that runs, NOT your latest edit's\. The end of the failed build:\n {2}a\n {2}error TS2304[^\n]*\nGeneration 4's lines:$/);
  assert.match(logsLead({ where: where(5, 4), timedOut: true }), /Generation 5 was STILL BUILDING when the wait for it ran out: the lines below are generation 4's, NOT your latest edit's/);
});

test("S7 and S1 words: which of resume's three cases a start took (from the client's own line); where the work of a deleted sandbox is", async () => {
  const { resumeSaid, describeLeft, exportsSaid } = await import("../../mcp/workspace.ts");
  assert.equal(resumeSaid("✓ sandbox 0523 running in us-west1\n✓ started from the automatic template x\n"), "");
  assert.match(resumeSaid("\u001b[32m✓\u001b[0m resuming \u001b[1mpinned\u001b[0m 052f4c33: it is still running. The same workspace, data and services.\n"), /^This sandbox was RESUMED, it was still running \(case 1 of 3\): this checkout now points at the same sandbox\. The client's own words: resuming pinned 052f4c33: it is still running/);
  assert.match(resumeSaid("x\n✓ resuming pinned from its capture of 2026-12-05 22:10 UTC (teardown.pinned): code, uncommitted changes and build cache as they were on its disk. Its data is gone: this is a fresh fork of the environment as it is now.\n"), /RESUMED, from the disk the platform held \(case 2 of 3\): a new sandbox on that disk\.[\s\S]*Its data is gone/);
  assert.match(resumeSaid("✓ resuming pinned from what it exported into this repository (refs/remotes/rlocal-052f4c33/pinned at 1a2b3c4d): a new sandbox, everything rebuilt. Ignored files are not restored. Its data is gone: this is a fresh fork of the environment as it is now.\n"), /RESUMED, from the branch it had exported into this repository \(case 3 of 3\): a new sandbox seeded from it\.[\s\S]*refs\/remotes\/rlocal-052f4c33\/pinned/);
  const base = { id: "052f4c33-255f-4150-818a-13ade27709bd", label: "base", name: "pinned" };
  const fork = { id: "229a57a3-0000-0000-0000-000000000000", label: "try-2", name: "pinned-try-2" };
  const output = "✓ work of sandbox pinned is in this repository as of its generation 4: rlocal-052f4c33/pinned\n⚠ work of sandbox pinned-try-2 could NOT be brought into this repository (timeout)\n";
  const left = describeLeft(exportsSaid(output, [base, fork]));
  assert.match(left, /^The work is in your repository as the branch rlocal-052f4c33\/pinned: remote-tracking branches, exported before the delete \(git log rlocal-052f4c33\/pinned\)\. A branch holds the COMMITS made there;[^\n]*refs\/rlocal\/052f4c33\/wip\/pinned[^\n]*Nothing was merged into your own branches or files\. NOT everything of rlocal-229a57a3\/pinned-try-2 \(fork try-2\) could be verified as exported/);
  assert.equal(describeLeft(exportsSaid("nothing about anyone\n", [base])), "", "a sandbox the client said nothing of gets no claim");
});

test("S4: production against the verified commit, read from the person's repository with nothing fetched: behind, has the commit, has the tree, or not said", async () => {
  const { productionOf, describeProduction } = await import("../../mcp/ship.ts");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "rlocal-prod-"));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-C", cwd, ...args], { encoding: "utf8" }).trim();
  try {
    const origin = join(dir, "origin.git");
    const repo = join(dir, "repo");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "a.txt"), "one\n");
    git(repo, "add", "."); git(repo, "commit", "-q", "-m", "one");
    assert.equal(productionOf(repo, { commit: git(repo, "rev-parse", "HEAD"), tree: git(repo, "rev-parse", "HEAD^{tree}") }), undefined, "no remote: nothing is claimed");
    git(repo, "remote", "add", "origin", origin); git(repo, "push", "-q", "-u", "origin", "main");
    const shipped = { commit: git(repo, "rev-parse", "HEAD"), tree: git(repo, "rev-parse", "HEAD^{tree}") };
    assert.equal(productionOf(repo, shipped)?.state, "has-commit");
    writeFileSync(join(repo, "a.txt"), "two\n");
    git(repo, "commit", "-q", "-am", "two");
    const verified = { commit: git(repo, "rev-parse", "HEAD"), tree: git(repo, "rev-parse", "HEAD^{tree}") };
    const behind = productionOf(repo, verified)!;
    assert.deepEqual({ remote: behind.remote, into: behind.into, state: behind.state }, { remote: "origin", into: "main", state: "behind" });
    assert.equal(productionOf(repo, { commit: "f".repeat(40), tree: "e".repeat(40) })?.state, "behind", "a commit this repository does not hold is not in production either");
    // A squash: another commit with the same files.
    git(repo, "checkout", "-q", "-b", "squash", "origin/main"); writeFileSync(join(repo, "a.txt"), "two\n"); git(repo, "commit", "-q", "-am", "squashed"); git(repo, "push", "-q", "origin", "squash:main");
    assert.equal(productionOf(repo, verified)?.state, "has-tree");
    const record = { commit: verified.commit, generation: 4, uncommitted: [] as string[] };
    assert.match(describeProduction(behind, record), new RegExp(`^PRODUCTION IS BEHIND what was verified: origin/main \\(as this repository last fetched it, at [0-9a-f]{8}\\) does not have commit ${verified.commit.slice(0, 8)}, which railway_check passed on generation 4\\. Nothing is shipped until the person says so; then railway_ship ships exactly that commit\\.$`));
    assert.match(describeProduction(behind, { ...record, uncommitted: ["a.txt"] }), /^PRODUCTION IS BEHIND what was verified: railway_check passed on generation 4 with 1 uncommitted change on top of commit [0-9a-f]{8}, and origin\/main [^\n]* does not have that change\. To ship: commit in the sandbox, check again/);
    // The commit under uncommitted work being in production does not make production current.
    assert.match(describeProduction({ ...behind, state: "has-commit" }, { ...record, uncommitted: ["a.txt", "b.txt"] }), /^PRODUCTION IS BEHIND[^\n]*2 uncommitted changes[^\n]*does not have those changes \(it has the commit under them\)/);
    assert.match(describeProduction({ ...behind, state: "has-commit" }, record), /^Production has what was verified: origin\/main[^\n]* contains commit/);
    assert.match(describeProduction({ ...behind, state: "has-tree" }, record), /holds the same files as commit/);
    assert.equal(describeProduction(undefined, record), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("railway_open's call to the daemon: POST /host { pid, providers: [\"claude\"] } once, only when the host's server is running; what the daemon answers, or its failure, is what is reported", async () => {
  const { registerHost } = await import("../../mcp/open.ts");
  const lines = "__guard present\n__agents claude codex \n__login ok\n__deps present\n__server loads\n__registered claude\n__note written\n__host warm\n";
  const none = parsePrepared(`${lines}__serving none\n__repo yes\n__open_done\n`)!;
  const up = parsePrepared(`${lines}__serving 4312\n__repo yes\n__open_done\n`)!;
  const asked: Array<{ route: string; body: Record<string, unknown> }> = [];
  const daemon = (answer: unknown) => async (route: string, body: Record<string, unknown>) => (asked.push({ route, body }), answer);
  assert.equal(await registerHost(none, daemon({ host: { pid: 1, providers: [] } })), undefined);
  assert.equal(asked.length, 0, "nothing running: the daemon is not asked");
  assert.deepEqual(await registerHost(up, daemon({ where: {}, host: { pid: 4312, providers: ["claude"] } })), { pid: 4312, providers: ["claude"] });
  assert.deepEqual(asked, [{ route: "/host", body: { pid: 4312, providers: ["claude"] } }], "one request; codex found by the login shell is not a provider the daemon is told of");
  assert.deepEqual(await registerHost(up, daemon({ where: {} })), { failed: "the daemon did not find that process" });
  assert.deepEqual(await registerHost(up, async () => { throw new Error("No workspace daemon answers in sandbox x\nmore"); }), { failed: "No workspace daemon answers in sandbox x" });
  assert.deepEqual(await registerHost(up, undefined), { failed: "no daemon to ask" });
});

test("edit-hash-from-the-caller: the hash on an edit is the one the agent passes, from its read or its last edit's result; the same call sent twice applies once; no hash is refused before anything is sent; the server reads nothing to get one", async () => {
  const { StandInDaemon } = await import("./daemon.ts");
  const { EDIT_ITEM, needsHash } = await import("../../mcp/workspace.ts");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-hash-")));
  mkdirSync(join(root, ".railway"), { recursive: true });
  writeFileSync(join(root, ".railway/railway.ts"), "export default {};\n");
  const P = "svc/hash3/count.ts";
  const live = new StandInDaemon({ [P]: "export const count = 1;\n", "svc/hash3/b.ts": "beta\n", "svc/hash3/c.ts": "gamma\n" });
  process.env.RAILWAY_MCP_WORKSPACE = "1";
  const server = await import("../../mcp/server.ts");
  server.setWorkspaceChannels(() => live);
  const routes = (route: string) => live.requests.filter(request => request.route === route);
  try {
    const call = async (tool: string, input: Record<string, unknown>) => {
      const result = (await server.callTool(tool, { cwd: root, target: "sandbox", ...input })) as { content: Array<{ text: string }>; isError?: boolean };
      return { text: result.content[0]!.text, isError: result.isError === true };
    };
    // The schema says it: an edit has no shape without a hash.
    assert.deepEqual(EDIT_ITEM.required, ["path", "hash"]);
    const tools = (await ((server.createServer() as any)._requestHandlers as Map<string, (request: unknown, extra: unknown) => Promise<any>>).get("tools/list")!({ method: "tools/list", params: {} }, {})).tools as Array<{ name: string; description: string; inputSchema: any }>;
    const editTool = tools.find(tool => tool.name === "railway_edit")!;
    assert.deepEqual(editTool.inputSchema.properties.edits.items.required, ["path", "hash"]);
    assert.match(editTool.description, /Every edit REQUIRES hash: the file's hash as you last saw it, which railway_read returns and which the result of each edit returns/);
    assert.deepEqual(tools.find(tool => tool.name === "railway_run")!.inputSchema.properties.edits.items.required, ["path", "hash"]);

    // railway_read prints the hash: 16 hex, the whole file's.
    const read = await call("railway_read", { path: P });
    const first = /svc\/hash3\/count\.ts \(\d+ lines?, hash ([0-9a-f]{16})\) ---/.exec(read.text)![1]!;
    assert.equal(first, hashOf("export const count = 1;\n"));

    // THE REVIEWER'S CASE. An edit whose old text is still there after it applies (so a second application would land), sent twice.
    const same = { path: P, old: "count = 1", new: "count = 1 + 1", hash: first };
    const once = await call("railway_edit", same);
    assert.equal(once.isError, false);
    const second = hashOf("export const count = 1 + 1;\n");
    assert.match(once.text, new RegExp(`Changed 1 file in the sandbox: svc/hash3/count\\.ts \\(hash ${second}\\)\\. That is generation 2`), "the result prints the file's new hash");
    const twice = await call("railway_edit", same);
    assert.equal(twice.isError, true);
    assert.match(twice.text, /Nothing was changed \(all or none\): operation 1 of 1 \(svc\/hash3\/count\.ts\) was refused: the file is not what the hash names/);
    assert.match(twice.text, /If this is a repeat of a request already sent, the change may ALREADY BE APPLIED\. Read the file and look before deciding; only a read gives the hash a change needs, and this refusal does not\.\nHere: railway_read reads the file and gives its hash/);
    // The refusal gives NO hash (the stand-in daemon's reply still carries one: it is not passed on, in words or in data), so
    // a third sending built from whatever the second printed cannot apply either: "read it first" is not words only.
    const refusedWhole = JSON.stringify(await server.callTool("railway_edit", { cwd: root, target: "sandbox", ...same }));
    assert.ok(!refusedWhole.includes(second), "the file's hash now is nowhere in the refusal");
    for (const found of new Set([...refusedWhole.matchAll(/[0-9a-f]{12,16}/g)].map(match => match[0]))) {
      const third = await call("railway_edit", { ...same, hash: found });
      assert.equal(third.isError, true, `a third sending with ${found}, taken from the refusal, is refused`);
    }
    const third = await call("railway_edit", same);
    assert.equal(third.isError, true);
    assert.equal(live.files.get(P), "export const count = 1 + 1;\n", "ONE write: the second sending did not apply again");
    assert.equal(live.generation, 2);
    assert.ok(routes("/edit").length >= 4 && routes("/edit").every(request => (request.body.operations as Array<{ hash?: string }>)[0]!.hash !== second), "the same call sent four times: never once was the daemon sent the hash the file has now");
    assert.equal((routes("/edit")[1]!.body.operations as Array<{ hash?: string }>)[0]!.hash, first, "what the daemon was sent is the caller's hash, not one this server moved on");
    assert.equal(routes("/read").length, 1, "the server read nothing of its own: the one read is the agent's");

    // A daemon that gives no sentence of its own (one from before `message`): the tools' own words, still with no hash in them.
    live.words = false;
    const older = await call("railway_edit", same);
    assert.match(older.text, /NOTHING WAS CHANGED \(all or none\): operation 1 of 1 \(svc\/hash3\/count\.ts\) was refused: the file is not what the hash you passed names[^\n]*it may ALREADY BE APPLIED\. Read the file with railway_read and look before deciding: only a read gives the hash an edit needs\./);
    assert.ok(!older.text.includes(second));
    live.words = true;
    // A chain of edits needs no read between them: the next edit carries the hash the last result printed.
    const printed = /count\.ts \(hash ([0-9a-f]{16})\)/.exec(once.text)![1]!;
    const chained = await call("railway_edit", { edits: [{ path: P, old: "1 + 1", new: "2", hash: printed }] });
    assert.equal(chained.isError, false);
    assert.equal(live.files.get(P), "export const count = 2;\n");
    assert.equal(routes("/read").length, 1);

    // No hash: refused HERE, before anything is sent, with how to get one. Replace, delete, rename; in railway_edit and in railway_run.
    const sent = live.requests.length;
    for (const input of [{ path: P, old: "2", new: "3" }, { edits: [{ path: P, old: "2", new: "3" }] }, { edits: [{ path: "svc/hash3/b.ts", delete: true }] }, { edits: [{ path: "svc/hash3/b.ts", rename_to: "svc/hash3/b2.ts" }] }, { edits: [{ path: P, old: "2", new: "3", hash: "  " }] }]) {
      const refused = await call("railway_edit", input);
      assert.equal(refused.isError, true, JSON.stringify(input));
      assert.ok(refused.text.includes(needsHash(((input as any).edits?.[0] ?? input).path)), refused.text);
      assert.match(refused.text, /railway_read returns it, and so does the result of each edit.*Nothing was changed\./s);
    }
    const notRun = await call("railway_run", { command: "true", edits: [{ path: P, old: "2", new: "3" }] });
    assert.equal(notRun.isError, true);
    assert.ok(notRun.text.includes(needsHash(P)));
    assert.equal(live.requests.length, sent, "not one request was made for any of them: nothing was read, changed or run");
    assert.equal(live.files.get(P), "export const count = 2;\n");

    // A hash that is not the file's (a guess, or a shortened one) goes as it is and is refused by the daemon: exact, all 16.
    const short = await call("railway_edit", { path: P, old: "2", new: "3", hash: hashOf(live.files.get(P)!).slice(0, 12) });
    assert.match(short.text, /Nothing was changed.*the file is not what the hash names/s);
    assert.doesNotMatch(short.text, /[0-9a-f]{16}/);
    assert.equal((routes("/edit").at(-1)!.body.operations as Array<{ hash?: string }>)[0]!.hash!.length, 12);

    // railway_write: a new file needs none; over a file that exists none is refused by the daemon (no read made for it), and the file's hash lets it through.
    assert.equal((await call("railway_write", { path: "svc/hash3/new.ts", content: "new\n" })).isError, false);
    const clobber = await call("railway_write", { path: "svc/hash3/c.ts", content: "clobber\n" });
    assert.match(clobber.text, /Nothing was changed.*it carries no hash, and the file exists.*Read the file, look, and send the change with the hash that read gives/s);
    assert.doesNotMatch(clobber.text, /[0-9a-f]{16}/);
    assert.equal(live.files.get("svc/hash3/c.ts"), "gamma\n");
    const over = await call("railway_write", { files: [{ path: "svc/hash3/c.ts", content: "delta\n", hash: hashOf("gamma\n") }] });
    assert.match(over.text, new RegExp(`svc/hash3/c\\.ts \\(hash ${hashOf("delta\n")}\\)`));
    assert.equal(routes("/read").length, 1, "still only the agent's own read");
    // The source has no way back: nothing in the tools layer attaches a hash from a memory of its own.
    const { readFileSync } = await import("node:fs");
    for (const file of ["../../mcp/workspace.ts", "../../mcp/server.ts"]) assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), "utf8"), /attachHashes|seen\.of\([^)]*\)\s*\}?\s*:\s*operation|hash: seen\./, file);
  } finally {
    delete process.env.RAILWAY_MCP_WORKSPACE;
    server.setWorkspaceChannels(undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("from inside a sandbox: a fork asked about is ANOTHER sandbox and home has not moved; the address to verify at is the in-VM one, and the public one is said to be the person's", async () => {
  const { homeLine, insideAddresses, verifyInside } = await import("../../mcp/workspace.ts");
  const other = homeLine({ kind: "sandbox-inside-other", name: "pinned", other: "pinned-try-1 (fork try-1)", naming: 'fork="try-1"' });
  assert.match(other, /^Your workspace is still the sandbox you are in \(pinned\): edit it with your own file tools and shell\. What follows is ANOTHER sandbox, pinned-try-1 \(fork try-1\): you are outside it, and your own file tools and shell do not reach it\. Read, edit and run in it with the workspace tools, naming it \(fork="try-1"\)\.$/);
  assert.doesNotMatch(other, /not with your own file tools|files on this machine are not what runs/, "the outside home line's words are not said to an agent inside");
  const plan = { services: [{ key: "api", name: "api" }, { key: "web", name: "web" }, { key: "db", name: "db" }], router: { port: 80, routes: [{ upstream: "api" }, { upstream: "web" }, { upstream: "storage" }] } };
  assert.deepEqual(insideAddresses(plan), [{ service: "api", url: "http://api.localhost" }, { service: "web", url: "http://web.localhost" }]);
  assert.deepEqual(insideAddresses({ ...plan, router: { ...plan.router, port: 8080 } })[0], { service: "api", url: "http://api.localhost:8080" });
  const home = verifyInside(insideAddresses(plan));
  assert.match(home, /^To verify from your shell here, use the in-VM addresses: api http:\/\/api\.localhost, web http:\/\/web\.localhost \(for example curl -s http:\/\/api\.localhost\/<path>; a request there waits for a build in flight\)\. The public https addresses in this result are for the PERSON to open; from a shell inside a sandbox they may not connect at all \(curl: exit 7\), and that says nothing about the service\.$/);
  const fork = verifyInside(insideAddresses(plan), { name: "pinned-try-1 (fork try-1)", naming: 'fork="try-1"' });
  assert.match(fork, /^To verify in pinned-try-1 \(fork try-1\), make the request THERE, at its in-VM address: railway_run fork="try-1" command="curl -s http:\/\/api\.localhost\/<path>"/);
  assert.match(verifyInside([]), /http:\/\/<service>\.localhost/, "with no plan to read, the shape of the address is still given");
  // The skill served inside says it too, within the size limit.
  const { insideSkill } = await import("../../mcp/skill-inside.ts");
  const { readFileSync } = await import("node:fs");
  const skill = insideSkill(readFileSync(new URL("../../mcp/skill/railway/SKILL.md", import.meta.url), "utf8"));
  assert.match(skill, /Verify with\s+curl at the in-VM addresses status gives \(`http:\/\/<service>\.localhost`\):\s+the public addresses are for the person, and may not connect from here\./);
  assert.ok(Buffer.byteLength(skill) < 15_500, `${Buffer.byteLength(skill)} bytes`);
});

test("railway_open's login-file lines: IS_SANDBOX=1 and the browser-sandbox variable reach a host's server started through `sh -l` AND through `bash -l`, whichever file a login bash reads; the guard still stops a plain sh before the bash-only rest; written once", async () => {
  const { profileScript, profileBlock, PROFILE_EXPORTS } = await import("../../mcp/open.ts");
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  assert.deepEqual(PROFILE_EXPORTS, ["export IS_SANDBOX=1", "export T3CODE_SERVER_BROWSER_SANDBOX=0"]);
  const { settleShellLine } = await import("../../src/settle.ts");
  assert.ok(prepareScript(TARGET, "n").startsWith(profileScript("/root", settleShellLine(TARGET.projectDir))), "the first thing the prepare does, with the daemon owner's own settle line for this project");
  assert.ok(profileBlock(true, settleShellLine("/work/launchpad")).split("\n")[1]!.startsWith(`[ "$(cat '/work/launchpad/.railway/local/workspace/settled-for' 2>/dev/null)" = "\${RAILWAY_SANDBOX_ID:-unknown}" ] || {`), "the settle is the block's first line, as the daemon owner wrote it");
  // With a settle command named, it is the block's first line, before the exports, and its failure or output stops nothing.
  assert.match(profileBlock(true, "rlocal settle || true"), /^# >>> rlocal[^\n]*\nrlocal settle \|\| true\nexport IS_SANDBOX=1\nexport T3CODE_SERVER_BROWSER_SANDBOX=0\n\[ -n "\$\{BASH_VERSION:-\}" \] \|\| return 0\n# <<< rlocal <<<$/);
  assert.doesNotMatch(profileBlock(true), /settle/);
  const sh = ["/bin/dash", "/usr/bin/dash"].find(existsSync) ?? "sh"; // a plain POSIX sh, as the sandbox image's sh is
  const bash = ["/bin/bash", "/usr/bin/bash"].find(existsSync) ?? "bash"; // the system's own, by path: a version manager's shim is not a shell
  const said = (home: string, shell: string) => spawnSync(shell, ["-l", "-c", 'echo "[$IS_SANDBOX|$T3CODE_SERVER_BROWSER_SANDBOX|${REST:-}|${SETTLED:-}]"'], { encoding: "utf8", cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin" } });
  const write = (home: string, settle = "") => spawnSync("sh", ["-c", profileScript(home, settle)], { encoding: "utf8" }).stdout.trim().split("\n");
  const bashOnly = "shopt -s histappend 2>/dev/null || exit 9\nexport REST=ran\n"; // what the image's .profile is like: a plain sh must not reach it
  const homes: string[] = [];
  const home = () => (homes.push(mkdtempSync(join(tmpdir(), "rlocal-profile-"))), homes.at(-1)!);
  try {
    // 1. The image as it is: a bash-only .profile, no .bash_profile.
    const plain = home();
    writeFileSync(join(plain, ".profile"), bashOnly);
    assert.deepEqual(write(plain), ["__guard added", "__bashfile none"]);
    assert.match(said(plain, sh).stdout, /\[1\|0\|\|\]/, "sh -l: the exports, and the guard returned before the bash-only rest");
    assert.equal(said(plain, sh).status, 0);
    assert.match(said(plain, bash).stdout, /\[1\|0\|ran\|\]/, "bash -l with no file of its own reads .profile: the exports and the rest");
    const once = readFileSync(join(plain, ".profile"), "utf8");
    assert.deepEqual(write(plain), ["__guard present", "__bashfile none"]);
    assert.equal(readFileSync(join(plain, ".profile"), "utf8"), once, "a second open changes nothing");
    assert.ok(once.endsWith(bashOnly) && once.split("# >>> rlocal").length === 2);
    // 2. A sandbox prepared by an earlier version (the lone guard line first): replaced by the block, not doubled.
    const older = home();
    writeFileSync(join(older, ".profile"), `${PROFILE_GUARD}\n${bashOnly}`);
    assert.deepEqual(write(older), ["__guard added", "__bashfile none"]);
    assert.equal(readFileSync(join(older, ".profile"), "utf8").split(PROFILE_GUARD).length, 2, "one guard line");
    assert.match(said(older, sh).stdout, /\[1\|0\|\|\]/);
    // 3. A .bash_profile exists: a login bash reads it and SKIPS .profile, so the exports are put there too (no guard: it is bash's own file).
    const withBash = home();
    writeFileSync(join(withBash, ".profile"), bashOnly);
    writeFileSync(join(withBash, ".bash_profile"), "export REST=bash-profile\n");
    assert.deepEqual(write(withBash), ["__guard added", `__bashfile ${withBash}/.bash_profile`]);
    assert.match(said(withBash, bash).stdout, /\[1\|0\|bash-profile\|\]/);
    assert.match(said(withBash, sh).stdout, /\[1\|0\|\|\]/);
    assert.doesNotMatch(readFileSync(join(withBash, ".bash_profile"), "utf8"), /BASH_VERSION/);
    assert.deepEqual(write(withBash), ["__guard present", `__bashfile ${withBash}/.bash_profile`]);
    // 4. Only .bash_login: the same, there.
    const withLogin = home();
    writeFileSync(join(withLogin, ".profile"), bashOnly);
    writeFileSync(join(withLogin, ".bash_login"), "export REST=bash-login\n");
    assert.deepEqual(write(withLogin), ["__guard added", `__bashfile ${withLogin}/.bash_login`]);
    assert.match(said(withLogin, bash).stdout, /\[1\|0\|bash-login\|\]/);
    // 5. No .profile at all: it is made, so sh -l still gets the exports.
    const none = home();
    assert.deepEqual(write(none), ["__guard created", "__bashfile none"]);
    assert.match(said(none, sh).stdout, /\[1\|0\|\|\]/);
    // 6. A settle command, once named: it runs first in both shells, and one that fails or prints stops nothing.
    const settled = home();
    writeFileSync(join(settled, ".profile"), bashOnly);
    writeFileSync(join(settled, "settle"), `#!/bin/sh\necho noise; touch ${settled}/ran; exit 3\n`, { mode: 0o755 });
    // The real line, pointed at a stand-in for the settle program: the mark names another sandbox, so it runs; it prints and fails, and the login neither hears nor fails.
    mkdirSync(join(settled, "p/.railway/local/workspace"), { recursive: true });
    writeFileSync(join(settled, "p/.railway/local/workspace/settled-for"), "another-sandbox");
    writeFileSync(join(settled, "settle.ts"), `console.log("noise"); require("node:fs").writeFileSync(${JSON.stringify(join(settled, "ran"))}, ""); process.exit(3);\n`);
    write(settled, settleShellLine(join(settled, "p"), join(settled, "settle.ts")));
    const through = said(settled, sh);
    assert.match(through.stdout, /^\[1\|0\|\|\]\n$/, "silent: the launcher's own output is not disturbed");
    assert.equal(through.status, 0);
    assert.ok(existsSync(join(settled, "ran")) || spawnSync("sh", ["-c", "command -v node"], { env: { PATH: "/usr/bin:/bin" } }).status !== 0, "it ran first (where the login shell's own PATH has node)");
    // Where the mark names this sandbox: one cat and a comparison, nothing run.
    rmSync(join(settled, "ran"), { force: true });
    writeFileSync(join(settled, "p/.railway/local/workspace/settled-for"), "unknown");
    assert.match(said(settled, sh).stdout, /^\[1\|0\|\|\]\n$/);
    assert.equal(existsSync(join(settled, "ran")), false);
  } finally {
    for (const each of homes) rmSync(each, { recursive: true, force: true });
  }
});

test("railway_open makes sure the sandbox's counted session runs before it reports it open: running is said, not running is started through the client and waited for, and a failure is NOT DONE with the reason", async () => {
  const { ensureSession, describeSession } = await import("../../mcp/open.ts");
  const { StandInDaemon } = await import("./daemon.ts");
  // The stand-in daemon, answering /state as a sandbox's daemon does (src/workspace-server.ts: alive.session).
  const sandbox = (session: { running: boolean } | undefined) => {
    const daemon = new StandInDaemon({});
    const box = { session, starts: 0, asked: 0, state: async () => (box.asked++, { ...((await daemon.request("/state", {}).catch(() => ({}))) as object), ...(box.session ? { alive: { session: box.session } } : {}) }) };
    return box;
  };
  // Running: said, nothing started.
  const up = sandbox({ running: true });
  assert.deepEqual(await ensureSession({ state: up.state, start: async () => void up.starts++ }), { how: "running" });
  assert.equal(up.starts, 0);
  // Ended by its linger (a fork opened later): started ONCE, from outside, and reported only when the daemon says it runs.
  const ended = sandbox({ running: false });
  const started = await ensureSession({ state: ended.state, start: async () => (ended.starts++, setTimeout(() => (ended.session = { running: true }), 30), { session: "s", ms: 1 }), pauseMs: 10 });
  assert.ok("how" in started && started.how === "started" && started.ms >= 20, JSON.stringify(started));
  assert.equal(ended.starts, 1);
  assert.ok(ended.asked >= 3, "asked again until it ran");
  // No daemon answers at all: the session is the daemon's own start, so it is started.
  let alive = false;
  const none = await ensureSession({ state: async () => (alive ? { alive: { session: { running: true } } } : Promise.reject(new Error("No workspace daemon is answering"))), start: async () => void (alive = true), pauseMs: 5 });
  assert.ok("how" in none && none.how === "started");
  // Started but never runs; cannot be started; a daemon that says nothing of a session: each NOT DONE, with why.
  const never = sandbox({ running: false });
  assert.deepEqual(await ensureSession({ state: never.state, start: async () => undefined, waitMs: 40, pauseMs: 10 }), { failed: "the counted session was started, but after 0 s the sandbox's daemon does not say it is running" });
  assert.deepEqual(await ensureSession({ state: never.state, start: async () => Promise.reject(new Error("exec refused\nmore")) }), { failed: "the counted session could not be started (exec refused)" });
  const silent = sandbox(undefined);
  assert.deepEqual(await ensureSession({ state: silent.state, start: async () => void silent.starts++ }), { failed: "this sandbox's daemon answered but did not say whether its counted session runs, so none was started" });
  assert.equal(silent.starts, 0);
  // The words, and the first line of the result.
  assert.match(describeSession({ how: "running" }), /^ {2}done {2}counted session: running\. It is what keeps the platform from reaping this sandbox while there is work in hand inside/);
  assert.match(describeSession({ how: "started", ms: 2300 }), /^ {2}done {2}counted session: started now \(2\.3 s; it was not running\)\./);
  assert.match(describeSession({ failed: "x" }), /^ {2}NOT DONE {2}counted session: x\. Without it nothing holds this sandbox: it is reaped at its idle timeout even with an agent mid-turn inside\. Call railway_open again\.$/);
  assert.equal(describeSession(undefined), "");
  const prepared = parsePrepared("__guard present\n__agents claude \n__login ok\n__deps present\n__server loads\n__registered claude\n__note written\n__host warm\n__serving none\n__repo yes\n__open_done\n")!;
  assert.match(describeOpen(TARGET, prepared, { ms: 1 }, undefined, { how: "started", ms: 900 }), /^Sandbox pinned-posts \(4aa004c5\) is prepared to be opened[\s\S]*\n {2}done {2}counted session: started now/);
  assert.match(describeOpen(TARGET, prepared, { ms: 1 }, undefined, { failed: "the counted session could not be started (exec refused)" }), /^Sandbox pinned-posts \(4aa004c5\) is NOT ready to be opened[\s\S]*\n {2}NOT DONE {2}counted session: the counted session could not be started/);
  // In the server: railway_open asks before it reports, on whatever sandbox it was pointed at (home, a fork, a named one), through the client's one gate.
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(source, /const session = await ensureSession\(\{[\s\S]{0,400}startSession\(\{ sandboxId: box\.id, environmentId: environment, projectDir: target\.projectDir \}, \{ force: true \}\)[\s\S]{0,1400}describeOpen\(target, prepared, \{ ms: Date\.now\(\) - started \}, registered, session, carried, asHome\)/);
});

test("S8, a project read from a linked environment: railway_up takes `tree`; a service that runs its deployed image is named with the directory taken for its code, how sure that is, and the exact call that makes edits run; an edit under it says it does not run; two directories that fit are never chosen between", async () => {
  const { toOptions, toSlice, toTree, toUpArgs } = await import("../../mcp/model.ts");
  const { describeImageRuns, imageRunNote, treeCall } = await import("../../mcp/workspace.ts");
  const { imageRunsOf, treeWords } = await import("../../mcp/server.ts");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  // The argument, in each form, down to the command line of `rlocal up`.
  assert.deepEqual(toTree(["api", "web=apps/site"]), { names: ["api", "web"], dirs: { web: "apps/site" } });
  assert.deepEqual(toTree({ api: "apps/api" }), { names: ["api"], dirs: { api: "apps/api" } });
  assert.deepEqual(toTree(undefined), { names: [], dirs: {} });
  assert.throws(() => toTree({ api: 3 as never }), /needs a directory/);
  assert.deepEqual(toSlice({ only: ["api"], tree: { api: "apps/api" } }), { only: ["api"], tree: ["api"] });
  const options = toOptions({ cwd: "/p", only: ["api"], tree: { api: "apps/api" } }, { cwd: "/p" });
  assert.deepEqual(options.treeDirs, { api: "apps/api" });
  assert.deepEqual(toUpArgs(options), ["up", "--only", "api", "--tree", "api=apps/api"]);
  assert.deepEqual(toUpArgs(toOptions({ cwd: "/p", tree: ["api"] }, { cwd: "/p" })), ["up", "--tree", "api"]);
  const tools = (await ((await import("../../mcp/server.ts")).createServer() as any)._requestHandlers.get("tools/list")!({ method: "tools/list", params: {} }, {})).tools as Array<{ name: string; inputSchema: any }>;
  assert.match(tools.find(tool => tool.name === "railway_up")!.inputSchema.properties.tree.description, /Services you are EDITING: built from the code in this directory instead of run from the image the environment deployed[\s\S]*more than one could be it, the call stops and lists them rather than guess/);
  // The core's refusals, in the tool's own argument.
  assert.equal(treeWords("--tree api: more than one directory here could be it:\n  apps/api  (has package.json)\nChoose one, for example: --tree api=apps/api  (it is remembered)"), 'tree=["api"]: more than one directory here could be it:\n  apps/api  (has package.json)\nChoose one, for example: tree={"api": "apps/api"}  (it is remembered)');
  assert.equal(treeWords("Say where its code is: --tree api=<directory>"), 'Say where its code is: tree={"api": "<directory>"}');

  // Which services run a deployed image, and where the core says their code is: against a real directory, with the core's own mapTrees.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-s8-")));
  try {
    mkdirSync(join(root, "apps/api/src"), { recursive: true });
    writeFileSync(join(root, "apps/api/package.json"), "{}");
    const project = { name: "launchpad", resources: [{ type: "service", name: "api", image: "oven/bun@sha256:3aa040e5aaaabbbbccccddddeeeeffff0000111122223333" }, { type: "service", name: "db", image: "ghcr.io/railwayapp-templates/postgres-ssl:16" }, { type: "service", name: "worker", image: "x/worker:1" }] };
    const loaded = (more: object = {}) => ({ evaluated: { file: "", root, project, ms: 0 }, plan: { services: [{ name: "api" }, { name: "db" }] }, environment: { truth: "environment", linked: { how: "rlocal-link", via: "", notice: "" }, ...more } }) as never;
    const runs = imageRunsOf(loaded());
    assert.deepEqual(runs, [{ service: "api", image: project.resources[0]!.image, directory: "apps/api", how: "inferred" }], "api has one directory of its name; db has no code here; worker is not in the slice");
    assert.deepEqual(imageRunsOf(loaded({ trees: [{ service: "api", directory: "apps/api", how: "flag" }] })), [], "a service named in tree is built from the directory: not listed");
    assert.deepEqual(imageRunsOf({ evaluated: { file: "", root, project, ms: 0 }, plan: { services: [{ name: "api" }] } } as never), [], "a project described by a Railway file: nothing is claimed here");
    const at = { target: "local" as const, only: ["api"] };
    assert.equal(treeCall("api", "apps/api", at), 'railway_up target="local" only=["api"] tree={"api":"apps/api"}');
    // railway_up's and railway_status's line.
    assert.equal(
      describeImageRuns(runs, at),
      'api runs the DEPLOYED IMAGE (oven/bun@sha256:3aa040e5aaaabbbbccccddddeeeef...), not the code in this directory: your edits to apps/api will NOT run until railway_up target="local" only=["api"] tree={"api":"apps/api"} builds api from there (apps/api is taken for its code: the only directory of that name with a project file: a guess by name, not a fact; tree={"api": "<directory>"} names another).',
    );
    // The edit's line: only for files under that directory.
    const note = imageRunNote(["apps/api/src/index.ts", "README.md"], runs, at);
    assert.match(note, /^THIS EDIT IS SAVED BUT DOES NOT RUN: apps\/api\/src\/index\.ts is under apps\/api, taken for the code of api \(the only directory of that name with a project file: a guess by name, not a fact\), and api runs the DEPLOYED IMAGE \(oven\/bun@sha256[^)]*\), not this code\. Checking it now checks the old code\. To run the edit: railway_up target="local" only=\["api"\] tree=\{"api":"apps\/api"\} \(it builds api from apps\/api\); then railway_check\.$/);
    assert.equal(imageRunNote(["README.md", "apps/apiary/x.ts"], runs, at), "", "a file outside it: nothing is said");
    // Two directories fit: the core stops, and so do the words.
    mkdirSync(join(root, "services/api"), { recursive: true });
    writeFileSync(join(root, "services/api/package.json"), "{}");
    const two = imageRunsOf(loaded());
    assert.deepEqual(two, [{ service: "api", image: project.resources[0]!.image, candidates: ["apps/api", "services/api"] }]);
    assert.match(describeImageRuns(two, at), /^api runs the DEPLOYED IMAGE[^\n]*: edits to its code will NOT run\. More than one directory could be its code \(apps\/api, services\/api\), so none is assumed: to run your edits, say which, e\.g\. railway_up target="local" only=\["api"\] tree=\{"api":"apps\/api"\}\.$/);
    assert.match(imageRunNote(["services/api/main.ts"], two, at), /^THIS EDIT MAY NOT RUN: api runs the DEPLOYED IMAGE[^\n]*more than one directory could be its code \(apps\/api, services\/api\); your edit is in services\/api\. Nothing is assumed\. If that is api's code, make it run with railway_up target="local" only=\["api"\] tree=\{"api":"services\/api"\}; then railway_check\.$/);
    assert.equal(imageRunNote(["README.md"], two, at), "");
    // Sure, when the environment itself names the directory.
    assert.match(describeImageRuns([{ service: "web", directory: "apps/web", how: "environment" }], { target: "local" }), /apps\/web is taken for its code: the environment's own root directory for it: sure;/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  // In the server: said on railway_up's result, on local status, and after an edit on the local target of a project with no Railway file.
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(source, /const images = describeImageRuns\(imageRunsOf\(loaded\), \{ target: "local"/);
  assert.match(source, /if \(!described\) unrun = imageRunNote\(edited, imageRunsOf\(await loadFor\(options\)\)/);
  assert.match(source, /tree: options\.slice\.tree \};\n/, "tree given alone is added to the slice that runs");
});

test("the local daemon not answering is not said as 'nothing runs': the words say the services may still be running, that railway_up brings the daemon back without restarting what has not changed, and that this call did nothing", async () => {
  const { NO_LOCAL_DAEMON } = await import("../../mcp/workspace.ts");
  assert.match(NO_LOCAL_DAEMON, /^The workspace daemon for this directory is not answering \(waited 15 s\)/);
  assert.match(NO_LOCAL_DAEMON, /That is the daemon only: the SERVICES may all still be running \(railway_status says; it reads Docker, not the daemon\), but this tool works through the daemon and did nothing\./);
  assert.match(NO_LOCAL_DAEMON, /call railway_up with the same arguments as before: it starts the daemon and applies the slice as it is, and a service whose inputs have not changed is left running, not restarted\. Then make this call again\.$/);
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(source, /if \(!answer\) throw new Error\(NO_LOCAL_DAEMON\);/);
  assert.doesNotMatch(source, /railway_up starts it; then call this again\."\);\n\s+if \(answer\.status !== 200\) throw new Error\(`The workspace daemon refused/, "the old sentence is gone from the local channel");
});

test("railway_open on a copy removes nothing of a host's state and writes no mark (the daemon is the one owner of a copy's carried identity); it says whose state was found, who settles it, and what is not claimed", async () => {
  const { describeCopy, SETTLED_HOSTS } = await import("../../mcp/open.ts");
  const base = { sandboxId: "052f4c33-255f-4150-818a-13ade27709bd", environmentId: "env-1", name: "pinned", projectDir: "/work/launchpad" };
  const fork = { ...base, sandboxId: "229a57a3-0000-0000-0000-000000000000", name: "pinned-try-1", fork: true };
  for (const target of [base, fork]) {
    const script = prepareScript(target, "n");
    assert.doesNotMatch(script, /rlocal-opened-for|environment-id|CARRIED/, "nothing of a host's state is removed or marked, fork or not");
    assert.doesNotMatch(script.split("\n").filter(line => line.includes(".t3")).join("\n"), />\s*\/root\/\.t3|mv |rm /, "the host's directory is only looked at");
  }
  assert.deepEqual(SETTLED_HOSTS.map(host => host.name), ["t3"]);
  // The one line that looks, run as sh would against a scratch root: it names the hosts whose state is there and changes nothing.
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const root = mkdtempSync(join(tmpdir(), "rlocal-copy-"));
  const look = prepareScript(fork, "n").split("\n").filter(line => line.includes("__hoststate")).join("\n").replaceAll("/root/.t3", `${root}/.t3`);
  try {
    assert.equal(spawnSync("sh", ["-c", look], { encoding: "utf8" }).stdout.trim(), "__hoststate");
    mkdirSync(join(root, ".t3/userdata"), { recursive: true });
    writeFileSync(join(root, ".t3/userdata/environment-id"), "its-own-after-a-settle");
    assert.equal(spawnSync("sh", ["-c", look], { encoding: "utf8" }).stdout.trim(), "__hoststate t3");
    assert.equal(readFileSync(join(root, ".t3/userdata/environment-id"), "utf8"), "its-own-after-a-settle", "an identity the daemon's settle and the host then made the copy's own is left alone");
    assert.deepEqual(readdirSync(join(root, ".t3")), ["userdata"], "no mark was written");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const prepared = (more: string) => parsePrepared(`__guard present\n__agents claude \n__login ok\n__deps present\n__server loads\n__registered claude\n__note written\n__host warm\n${more}__repo yes\n__open_done\n`)!;
  assert.deepEqual(prepared("__serving none\n__hoststate t3 \n").hostState, ["t3"]);
  assert.equal(describeCopy(base, prepared("__serving none\n__hoststate t3 \n")), "", "not a copy: no line");
  const known = describeCopy(fork, prepared("__serving none\n__hoststate t3 \n"));
  const SEEN = /That is NOT proven yet, for any host: for T3 0\.1\.x it has been seen once, from outside, with a stand-in doing the settle \(the carried turn showed as cancelled, with a 'Server restarted' notice\)\. Do not rely on it\. If a host's server was already running on the copy before the settle, nothing was settled\./;
  assert.match(known, /^ {2}note {2}This is a fork: its disk is a copy of the base's, a host's own state included \(its threads, the base's identity, and any turn that was in flight in the base when the fork was made, the asking turn among them/);
  assert.match(known, /This tool removed nothing of it: the sandbox's daemon is the one that settles what a copy carried, before a host starts there[^\n]*so that the host takes this fork for a NEW environment of its own, and a carried turn is cancelled and not carried on by itself\./);
  assert.match(known, SEEN);
  assert.match(known, /The daemon has an entry for t3, whose state is on this disk; a host it has no entry for is not settled at all\.$/m);
  assert.doesNotMatch(known, /claimed for T3/, "nothing is claimed for any host until the proof legs pass");
  // A host with no entry in the daemon's list: the guarantee is not claimed, and the result says so.
  const unknown = describeCopy(fork, prepared("__serving none\n__hoststate \n"));
  assert.match(unknown, /NO state of a host the daemon knows \(t3\) is on this disk: if you open this fork in any other host, nothing settles what that host carried, and that no turn carried from the base runs here unasked is NOT claimed\.$/m);
  assert.match(describeCopy(fork, prepared("__serving 4312\n__hoststate t3 \n")), /A host's server is ALREADY RUNNING here \(pid 4312\): if it started before the daemon's settle, it started on the carried state and nothing was settled; this tool cannot tell which\.$/m);
  assert.match(describeOpen(fork, prepared("__serving none\n__hoststate \n"), { ms: 1 }), /\n {2}note {2}This is a fork[^\n]*NOT claimed\.\n/);
  // The other copies: EVERY copy gets a new host identity (decision copy-identity). A start from a template: no "asking turn".
  const template = describeCopy({ ...base, copy: "template" }, prepared("__serving none\n__hoststate t3 \n"));
  assert.match(template, /^ {2}note {2}This sandbox was started from a template: its disk is a copy of the saved sandbox's, a host's own state included \(its threads, the saved sandbox's identity, and any turn that was in flight when it was saved\)\. This tool removed nothing of it[^\n]*the host takes this sandbox for a NEW environment of its own, and a carried turn is cancelled/);
  assert.match(template, SEEN);
  assert.doesNotMatch(template, /asking turn/);
  // A resume of a sandbox that no longer exists: a NEW environment too; the host lists it anew with the carried threads, the old entry stays dead.
  const resumed = describeCopy({ ...base, copy: "resume" }, prepared("__serving none\n__hoststate \n"));
  assert.match(resumed, /^ {2}note {2}This sandbox was RESUMED from the disk the platform held of one that no longer exists[^\n]*the host takes this sandbox for a NEW environment, as with every copy: the host application lists it as a new environment that holds the carried threads, and the entry of the sandbox it continues stays dead, and a carried turn is cancelled/);
  assert.match(resumed, /that no turn carried from the sandbox it continues runs here unasked is NOT claimed\.$/m);
  assert.doesNotMatch(resumed, /KEPT|same environment/);
  assert.match(readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8"), /const copyKind = isFork \? \("fork" as const\) : home\?\.id !== box\.id \? undefined : upLog && \/case 2 of 3\/\.test\(resumeSaid\(headOf\(upLog\)\)\) \? \("resume" as const\) : home\?\.template \? \("template" as const\) : undefined;/);
  // What the fork's own daemon says of what its disk carried (/state carried), printed as given.
  const told = describeCopy(fork, prepared("__serving 4312\n__hoststate t3 \n"), { unsettled: [{ host: "t3", base: "/root/.t3", why: "its server was already running on this copy (pid 4312) when the disk was first settled here, so nothing of it was changed" }], claimed: false });
  assert.match(told, /\n {2}NOT SETTLED {2}t3: its server was already running on this copy \(pid 4312\) when the disk was first settled here, so nothing of it was changed\.$/);
  assert.match(describeCopy(fork, prepared("__serving none\n__hoststate t3 \n"), { failed: "the settle of what this disk carried failed (disk full): what it carried may still act or hold here, and nothing is claimed of this copy", claimed: false }), /\n {2}NOT SETTLED {2}the settle of what this disk carried failed \(disk full\)[^\n]*nothing is claimed of this copy\.$/);
  assert.match(describeCopy(base, prepared("__serving none\n__hoststate t3 \n"), { claimed: false }), /^ {2}NOT CLAIMED {2}this sandbox's daemon claims nothing about what this disk carried\.$/);
  assert.equal(describeCopy(base, prepared("__serving none\n__hoststate t3 \n"), {}), "");
  // railway_fork asked from inside: the fork carries the asking turn, and what becomes of it when the fork is opened.
  const { FORK_CARRIES } = await import("../../mcp/open.ts");
  assert.match(FORK_CARRIES, /its threads, this conversation among them, and THIS TURN, which the copy holds as in flight\. A fork is NOT open in the host until it is opened \(railway_open fork=<label>\)/);
  assert.match(FORK_CARRIES, /The fork's daemon settles what was carried before a host starts there, so that the turn it carried is cancelled and not carried on by itself\. That is NOT proven yet, for any host: for T3 0\.1\.x it has been seen once, from outside, with a stand-in doing the settle[^\n]*Do not rely on it\. If a host's server was already running on the copy before the settle, nothing was settled\. What you do next happens here, not in the forks\.$/);
  assert.doesNotMatch(FORK_CARRIES, /claimed for T3/);
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(source, /calls\.getStore\(\)\?\.caller !== undefined\s*\?\s*`\$\{FORK_CARRIES\} /, "said when the fork was asked for from inside (a relayed call), and only then");
});


// ---- story S5: a wait returns on a change or at its limit; a status speaks only for its own directory ----------------

test("S5: a failure this start was already told of does not end a later wait again; a different one, or the same after it went away, does", async () => {
  const { failingStep } = await import("../../mcp/remote.ts");
  const a1 = { at: "2026-12-06T03:36:01Z", names: "api" };
  const a2 = { at: "2026-12-06T03:36:05Z", names: "api" };
  // First time: believed on the feed's second write, not its first, and not on the same write read twice.
  let step = failingStep(undefined, a1, undefined);
  assert.deepEqual(step, { seen: a1, report: false });
  assert.equal(failingStep(step.seen, a1, undefined).report, false);
  assert.equal(failingStep(step.seen, a2, undefined).report, true);
  // The next call of the same start (reported: "api"): the same failure, however many writes, is not news.
  step = failingStep(undefined, a1, "api");
  assert.deepEqual(step, { seen: undefined, report: false });
  for (const at of ["03:36:09", "03:36:13", "03:36:17", "03:40:00"]) assert.equal(failingStep(step.seen, { at, names: "api" }, "api").report, false);
  // Another service failing as well is a change: reported after two writes.
  step = failingStep(undefined, { at: "t1", names: "api,worker" }, "api");
  assert.equal(step.report, false);
  assert.equal(failingStep(step.seen, { at: "t2", names: "api,worker" }, "api").report, true);
  // Nothing failing clears what was seen.
  assert.deepEqual(failingStep(a1, undefined, undefined), { seen: undefined, report: false });
  assert.deepEqual(failingStep(a1, { at: "t3", names: "" }, "api"), { seen: undefined, report: false });
});

test("S5: with the start ended and a service still inside its ready probe, the wait looks again until that changes or its limit, never returning early unchanged", async () => {
  const { lookUntil } = await import("../../mcp/server.ts");
  const starting = { phase: "starting", job: "succeeded" };
  const waiting = (seen: { phase: string; job: string }) => seen.phase === "starting" && seen.job !== "running";
  // A change ends it: the third look is READY.
  let looks = 0;
  const changed = await lookUntil(starting, async () => (++looks >= 3 ? { phase: "ready", job: "succeeded" } : starting), waiting, Date.now() + 5000, 5);
  assert.deepEqual(changed, { seen: { phase: "ready", job: "succeeded" }, limit: false, looks: 3 });
  // No change: it runs to the limit (not before), and says it was the limit.
  const began = Date.now();
  const held = await lookUntil(starting, async () => starting, waiting, began + 120, 10);
  assert.equal(held.limit, true);
  assert.equal(held.seen, starting);
  assert.ok(Date.now() - began >= 115, `returned after ${Date.now() - began} ms of a 120 ms wait`);
  assert.ok(held.looks >= 3);
  // Nothing to wait for: no look, no pause.
  assert.deepEqual(await lookUntil({ phase: "ready", job: "succeeded" }, async () => assert.fail("looked"), waiting, Date.now() + 5000, 5), { seen: { phase: "ready", job: "succeeded" }, limit: false, looks: 0 });
});

test("S5: when the start has succeeded, the answer says per service what is not ready and why", async () => {
  const { notReadyWords } = await import("../../mcp/workspace.ts");
  const nodes = [
    { name: "api", state: "starting", detail: "waiting for /health", off: false },
    { name: "db", state: "healthy", detail: "1/1 healthy", off: false },
    { name: "worker", state: "unhealthy", detail: "0/1 replicas up", off: false },
    { name: "docs", state: "off", detail: "", off: true },
  ];
  const said = notReadyWords("succeeded", nodes, { seconds: 120, limit: true });
  assert.match(said, /job succeeded/);
  assert.match(said, /2 of 3 services are NOT READY: api is starting \(waiting for \/health\); worker is unhealthy \(0\/1 replicas up\)\./);
  assert.match(said, /Waited 120 s, the whole of the wait asked for/);
  assert.match(said, /health check's start period/);
  assert.doesNotMatch(said, /db|docs/);
  assert.doesNotMatch(notReadyWords("succeeded", nodes, { seconds: 3, limit: false }), /Waited/);
  // Nothing to say while the start runs, when it failed (that has its own words), or when all that is wanted is up.
  assert.equal(notReadyWords("running", nodes), "");
  assert.equal(notReadyWords("failed", nodes), "");
  assert.equal(notReadyWords("succeeded", nodes.filter(node => node.name === "db" || node.off)), "");
});

test("S5: another directory's slice of the same name is said as a fact about this directory, with no advice to stop it; other messages are untouched", async () => {
  const { otherCopyWords } = await import("../../mcp/workspace.ts");
  // The core's sentence, as src/load.ts throws it.
  const core = readFileSync(new URL("../../src/load.ts", import.meta.url), "utf8");
  assert.match(core, /A copy of "\$\{[^}]+\}" from \$\{[^}]+\} is already running as "\$\{[^}]+\}"\. Stop it with rlocal down there/);
  const said = otherCopyWords('A copy of "launchpad" from /Users/someone/Code/other/demo is already running as "launchpad". Stop it with rlocal down there, or run this one beside it with --instance <name>.');
  assert.match(said, /^Nothing of this directory runs on this machine\./);
  assert.match(said, /started from another directory \(\/Users\/someone\/Code\/other\/demo, as "launchpad"\)/);
  assert.match(said, /left alone \(do not stop it\)/);
  assert.match(said, /instance="<a short name>"/);
  assert.doesNotMatch(said, /Stop it|rlocal down|--instance/);
  assert.equal(otherCopyWords("Docker is not running."), "Docker is not running.");
});

test("S5: the environment's listing inside another answer is bounded: late work is not waited for, and the answer says it was not listed", async () => {
  const { within } = await import("../../mcp/server.ts");
  const began = Date.now();
  assert.equal(await within(new Promise<string>(resolve => setTimeout(() => resolve("rows"), 2000).unref()), 40, "not listed"), "not listed");
  assert.ok(Date.now() - began < 1000);
  assert.equal(await within(Promise.resolve("rows"), 40, "not listed"), "rows");
  await assert.rejects(within(Promise.reject(new Error("no")), 40, "not listed"), /no/);
  const server = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  // The bound covers the whole listing, the reading of the project's file included (live run 4): what is left of it is what the asking gets.
  assert.match(server, /within\(listed, Math\.max\(1000, LISTING_LIMIT_MS - \(Date\.now\(\) - began\)\)/);
  assert.match(server, /timeoutMs: LISTING_EACH_MS/);
});

test("execs that are safe twice are run again when the transport gave up: the prepare, the logs, the looks; never a run, an edit or a start", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, readdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { profileScript } = await import("../../mcp/open.ts");
  const { SAFE_TWICE } = await import("../../mcp/remote.ts");
  const { transportFailed } = await import("../../src/sandbox.ts");
  assert.equal(SAFE_TWICE, 2);
  // What door A saw at 03:46Z is what the client's retry acts on; a command's own failure is not.
  assert.equal(transportFailed({ status: 1, output: "error decoding response body" }), true);
  assert.equal(transportFailed({ status: 1, output: "npm ERR! missing script" }), false);
  const server = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  const remoteSource = readFileSync(new URL("../../mcp/remote.ts", import.meta.url), "utf8");
  assert.match(server, /prepareScript\(target, note\), 300_000, \{ again: remote\.SAFE_TWICE \}\)/);
  assert.match(server, /logsScript\([^\n]*60_000, \{ again: remote\.SAFE_TWICE \}\)/);
  // A person's command is never run twice, and neither is rlocal itself (up, down) through runIn's exec.
  const runLine = server.split("\n").find(line => line.includes("remote.shellIn(") && line.includes("runScript("))!;
  assert.ok(runLine && !/again/.test(runLine), "railway_run's exec carries no again");
  assert.match(remoteSource, /return execIn\(site\.root, box, remoteRlocal\(site\.slug, args\), \{ timeoutMs \}\);/);
  assert.equal(remoteSource.split("\n").filter(line => line.includes("execIn(site.root, box, LOOK_COMMAND") && line.includes("again: SAFE_TWICE")).length, 2);
  // The prepare's only writes to a person's files, run twice: the same files, byte for byte, and nothing left beside them.
  const home = mkdtempSync(`${tmpdir()}/rlocal-twice-`);
  const run = () => spawnSync("sh", ["-c", profileScript(home, "echo settle")], { encoding: "utf8" });
  const first = run();
  const once = readFileSync(`${home}/.profile`, "utf8");
  const second = run();
  assert.match(first.stdout, /__guard created/);
  assert.match(second.stdout, /__guard present/);
  assert.equal(readFileSync(`${home}/.profile`, "utf8"), once);
  assert.deepEqual(readdirSync(home), [".profile"]);
  // The other writing steps end in one state however often they run: the install is guarded, the registration is remove-then-add, the note is overwritten.
  const script = prepareScript({ sandboxId: "s", environmentId: "e", projectDir: "/work/p" }, "note");
  assert.match(script, /if \[ -d [^\n]*node_modules\/@modelcontextprotocol\/sdk \]; then DEPS=present; else/);
  assert.match(script, /claude mcp remove --scope user railway-dev[^\n]*claude mcp add-json --scope user railway-dev/);
  assert.match(script, /printf '%s' 'note' > /);
  assert.doesNotMatch(script, /\s>>\s/, "nothing is appended");
});

test("from the inside home no result sends the agent to the workspace tools for its own sandbox: status, up and check (the sandbox line), run (the fix), and a fork or another sandbox still says the workspace tools", async () => {
  const { describeSandbox } = await import("../../mcp/model.ts");
  const { askedFromInside } = await import("../../mcp/server.ts");
  const { forInsideHome, homeLine } = await import("../../mcp/workspace.ts");
  const view = { workspace: true, backend: "raildev", id: "2c19784f", label: "base", state: "ready", volumes: [], previews: [] } as unknown as Parameters<typeof describeSandbox>[0];
  // Outside: the workspace tools. Inside: the agent's own tools, and not one word of the workspace tools.
  assert.match(describeSandbox(view), /read and edited there with the workspace tools/);
  const inside = describeSandbox({ ...view, inside: true });
  assert.match(inside, /^Runs in sandbox 2c19784f.*You are inside it: the code is here, and is read and edited with your own file tools and shell\./);
  assert.doesNotMatch(inside, /workspace tools|railway_edit|railway_read/);
  // The whole of a status from inside, as it is put together: home line first, then the sandbox line.
  const whole = [homeLine({ kind: "sandbox-inside", name: "launchpad-88b3" }), inside].join("\n");
  assert.equal(whole.match(/workspace tools/g)?.length, 1, "only the sentence about OTHER sandboxes and forks names them");
  assert.match(whole, /Reach any other sandbox, and every fork, through the workspace tools, naming it\./);
  // Who is inside: a relayed call from that sandbox, or this server running in it; never a caller in another sandbox, never a fork asked about from the base.
  assert.equal(askedFromInside("box-1", "box-1", undefined), true);
  assert.equal(askedFromInside("box-1", undefined, "box-1"), true);
  assert.equal(askedFromInside("fork-1", "box-1", undefined), false);
  assert.equal(askedFromInside("box-1", undefined, undefined), false);
  assert.equal(askedFromInside("box-1", "box-2", "box-1"), false);
  assert.equal(askedFromInside("", undefined, undefined), false);
  // Every result about a sandbox goes through one function, which marks it.
  const server = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.ok(server.includes("if (canvas.sandbox?.id && askedFromInside(canvas.sandbox.id, calls.getStore()?.caller, selfOf()?.id)) canvas.sandbox.inside = true;"));
  // railway_run's and railway_up's own sentences, said for the inside home; a fork's stays.
  assert.equal(forInsideHome("NOT RUN: generation 4 failed to build (api).\nFix it with railway_edit; the next run waits for the new build."), "NOT RUN: generation 4 failed to build (api).\nFix it with your own file tools; the next run waits for the new build.");
  assert.doesNotMatch(forInsideHome("Started in the background (job j): creating a sandbox, putting the code in it once, and building there. After that the sandbox is the workspace: edit the code in the sandbox with the workspace tools. Builds can take minutes."), /workspace tools/);
  const fork = "A fork is a sandbox you are not in: read, edit and run in one with the workspace tools and fork=<label>";
  assert.equal(forInsideHome(fork), fork);
  // The sentences this rewrites are the ones the server says: if one is reworded, this fails rather than passing silently.
  const workspace = readFileSync(new URL("../../mcp/workspace.ts", import.meta.url), "utf8");
  assert.equal(workspace.split("Fix it with railway_edit; the next run waits for the new build.").length, 3, "said once by describeRun, named once by forInsideHome");
  assert.ok(server.includes(" After that the sandbox is the workspace: edit the code in the sandbox with the workspace tools."));
});

// ---- story S6: a sandbox reached by name, with no record of it in this directory -------------------------------------

test("S6: railway_check {sandbox: name} whose check FAILS answers with the verdict and each failure (the daemon sends failures as strings), never a crash; passing, it says the same line as every other path", async () => {
  const { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { StandInDaemon } = await import("./daemon.ts");
  const { checkVerdict, failureLine } = await import("../../mcp/workspace.ts");
  // The daemon's own shape, as src/cli.ts builds it: one string per failure.
  assert.match(readFileSync(new URL("../../src/cli.ts", import.meta.url), "utf8"), /const failures = results\.filter\(result => !result\.ok\)\.map\(result => `\$\{result\.group\}: \$\{result\.subject\} \$\{result\.what\} -> \$\{result\.target\}: \$\{result\.detail\}`\);/);
  const failures = ["Routes: web GET / -> http://web.localhost/: answered 500", "References: api DATABASE_URL -> db:5432: connection refused"];
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-s6-")));
  mkdirSync(join(root, ".railway"), { recursive: true });
  writeFileSync(join(root, ".railway/railway.ts"), "export default {};\n");
  const daemon = new StandInDaemon({ "a.ts": "x\n" });
  let failing = true;
  const channel = { request: async (route: string, body: Record<string, unknown>, options?: { timeoutMs?: number }) => { const reply = (await daemon.request(route, body as never, options)) as Record<string, unknown>; return route === "/run" && body.check && failing ? { ...reply, check: { passed: 15, failed: 2, failures } } : reply; } };
  const before = process.env.RLOCAL_SANDBOX_TARGET;
  delete process.env.RLOCAL_SANDBOX_TARGET;
  process.env.RAILWAY_MCP_WORKSPACE = "1";
  const server = await import("../../mcp/server.ts");
  server.setWorkspaceChannels(() => channel as never);
  try {
    // The very arguments of the call that crashed.
    const failed = (await server.callTool("railway_check", { cwd: root, sandbox: "launchpad-7e2d" })) as { content: Array<{ text: string }>; isError?: boolean; structuredContent?: { check?: { failed?: number } } };
    assert.equal(failed.isError, true);
    assert.doesNotMatch(failed.content[0]!.text, /Cannot read properties|toLowerCase|FAILED INSIDE THE TOOL/);
    assert.match(failed.content[0]!.text, /^Wiring: 2 of 17 checks FAILED\.$/m);
    assert.match(failed.content[0]!.text, /^  FAIL Routes: web GET \/ -> http:\/\/web\.localhost\/: answered 500$/m);
    assert.match(failed.content[0]!.text, /^  FAIL References: api DATABASE_URL -> db:5432: connection refused$/m);
    assert.equal(failed.structuredContent?.check?.failed, 2);
    // Passing, with and without fresh: the line the local check and the check by record print (mcp/model.ts).
    failing = false;
    for (const more of [{}, { fresh: true }]) {
      const passed = (await server.callTool("railway_check", { cwd: root, sandbox: "launchpad-7e2d", ...more })) as { content: Array<{ text: string }>; isError?: boolean };
      assert.notEqual(passed.isError, true);
      assert.match(passed.content[0]!.text, /^Wiring: all 17 checks passed\.$/m);
    }
    assert.match(readFileSync(new URL("../../mcp/model.ts", import.meta.url), "utf8"), /`Wiring: all \$\{canvas\.checks\.total\} checks passed\.`/);
    // Pages named for a sandbox reached by name are said to be not requested, never silently dropped.
    const paged = (await server.callTool("railway_check", { cwd: root, sandbox: "launchpad-7e2d", fresh: true, pages: ["web:/u/quiet_fern"] })) as { content: Array<{ text: string }> };
    assert.match(paged.content[0]!.text, /The pages named were NOT requested/);
    // Both shapes of a failure, and one with fields missing, are lines.
    assert.equal(failureLine({ group: "Routes", subject: "web", what: "GET /", target: "http://x/", detail: "500" }), "  FAIL routes web GET / -> http://x/: 500");
    assert.equal(failureLine({ subject: "web" }), "  FAIL web");
    assert.equal(checkVerdict({ passed: 3, failed: 0 }), "Wiring: all 3 checks passed.");
    // The same failed check behind railway_run check=true: lines, not a crash.
    const ran = (await (failing = true, server.callTool("railway_run", { cwd: root, sandbox: "launchpad-7e2d", where: "workspace", command: "true", check: true }))) as { content: Array<{ text: string }> };
    assert.match(ran.content[0]!.text, /Check: 2 of 17 FAILED\.\n  FAIL Routes: web GET \//);
  } finally {
    delete process.env.RAILWAY_MCP_WORKSPACE;
    if (before !== undefined) process.env.RLOCAL_SANDBOX_TARGET = before;
    server.setWorkspaceChannels(undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("S6: every tool, given a sandbox by name in a directory with no record of it, answers or refuses in words; none answers with a raw exception", async () => {
  const { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { StandInDaemon } = await import("./daemon.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-s6-table-")));
  mkdirSync(join(root, ".railway"), { recursive: true });
  writeFileSync(join(root, ".railway/railway.ts"), "export default {};\n");
  const daemon = new StandInDaemon({ "a.ts": "one\n" });
  // The awkward replies a real daemon can give: a failed check with string failures.
  const channel = { request: async (route: string, body: Record<string, unknown>, options?: { timeoutMs?: number }) => { const reply = (await daemon.request(route, body as never, options)) as Record<string, unknown>; return route === "/run" && body.check ? { ...reply, check: { passed: 1, failed: 1, failures: ["Routes: web GET / -> x: 500"] } } : reply; } };
  const before = process.env.RLOCAL_SANDBOX_TARGET;
  delete process.env.RLOCAL_SANDBOX_TARGET;
  process.env.RAILWAY_MCP_WORKSPACE = "1";
  const server = await import("../../mcp/server.ts");
  server.setWorkspaceChannels(() => channel as never);
  const name = { cwd: root, sandbox: "launchpad-7e2d" };
  const table: Array<[string, Record<string, unknown>]> = [
    ["railway_status", {}],
    ["railway_check", {}],
    ["railway_check", { fresh: true }],
    ["railway_logs", {}],
    ["railway_logs", { service: "web" }],
    ["railway_run", { where: "workspace", command: "true" }],
    ["railway_run", { where: "workspace", command: "true", check: true }],
    ["railway_read", { path: "a.ts" }],
    ["railway_read", { path: "missing.ts" }],
    ["railway_edit", { path: "a.ts", old: "one", new: "two", hash: hashOf("one\n") }],
    ["railway_edit", { path: "a.ts", old: "one", new: "two" }],
    ["railway_search", { pattern: "one" }],
    ["railway_list", {}],
    ["railway_open", {}],
    ["railway_fork", {}],
    ["railway_env", {}],
    ["railway_show", {}],
  ];
  try {
    for (const [tool, more] of table) {
      const result = (await server.callTool(tool, { ...name, ...more })) as { content: Array<{ text: string }>; isError?: boolean };
      const said = result.content[0]?.text ?? "";
      assert.ok(said.length > 20, `${tool} ${JSON.stringify(more)} said something: ${said}`);
      assert.doesNotMatch(said, /FAILED INSIDE THE TOOL|Cannot read properties|is not a function|is not iterable|is not defined|undefined \(reading/, `${tool} ${JSON.stringify(more)}`);
    }
  } finally {
    delete process.env.RAILWAY_MCP_WORKSPACE;
    if (before !== undefined) process.env.RLOCAL_SANDBOX_TARGET = before;
    server.setWorkspaceChannels(undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("S6: a fault in the tool's own code is answered as that, with what was being done and the message after; a refusal the tool worded is left as it is", async () => {
  const { failureWords } = await import("../../mcp/workspace.ts");
  let thrown: unknown;
  try {
    (undefined as unknown as { group: string }).group.toLowerCase();
  } catch (error) {
    thrown = error;
  }
  const said = failureWords("railway_check", { sandbox: "launchpad-7e2d", cwd: "/somewhere/private" }, thrown);
  assert.match(said, /^railway_check \(sandbox="launchpad-7e2d"\) FAILED INSIDE THE TOOL: this is a fault in the tool's own code, not in your project and not in how you called it\./);
  assert.match(said, /NOT a verdict about your code or its wiring/);
  assert.match(said, /TypeError: Cannot read properties of undefined/);
  assert.doesNotMatch(said, /\/somewhere\/private/);
  assert.ok(!said.startsWith("Cannot read"));
  assert.equal(failureWords("railway_up", {}, new Error("There is no sandbox to fork yet.")), "There is no sandbox to fork yet.");
  assert.equal(failureWords("railway_up", {}, "plain"), "plain");
  // The one place every tool's failure passes.
  const server = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(server, /const message = silent \|\| otherCopyWords\(failureWords\(name, input, error\)\);/);
  // And no other place in callTool answers with a bare message.
  const body = server.slice(server.indexOf("export async function callTool"), server.indexOf("export function createServer"));
  assert.doesNotMatch(body, /text: error instanceof Error \? error\.message : String\(error\) \}\], isError: true/);
});

test("S6 follow-ups: railway_fork with sandbox= refuses in words; a check by name requests the pages at the addresses the platform lists; fresh by name is said to change nothing", async () => {
  const { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { StandInDaemon } = await import("./daemon.ts");
  const { forkNamedRefusal, previewsOfDomains } = await import("../../mcp/sandboxes.ts");
  const { describePages, pagesFor, requestPages } = await import("../../mcp/pages.ts");
  // (1) the words, from outside and from inside.
  const outside = forkNamedRefusal("launchpad-7e2d", false);
  assert.match(outside, /^Nothing was forked\. You named sandbox "launchpad-7e2d"/);
  assert.match(outside, /it forks the sandbox this directory records as its own/);
  assert.match(outside, /railway_up target="sandbox" resume="launchpad-7e2d"/);
  assert.match(outside, /There is no way to fork a named sandbox in one call from here\./);
  assert.match(forkNamedRefusal("x", true), /it forks the sandbox you are in/);
  // (2) the platform's listing, as the page requests take it; a domain with no address is left out.
  const previews = previewsOfDomains([{ prefix: "web", port: 8080, domain: "web-abc.example.dev" }, { prefix: "api", port: 8081, domain: "api-abc.example.dev" }, { prefix: "x", port: 1, domain: "" }]);
  assert.deepEqual(previews, [{ name: "web", url: "https://web-abc.example.dev" }, { name: "api", url: "https://api-abc.example.dev" }]);
  assert.deepEqual(previewsOfDomains(undefined), []);
  const pages = pagesFor(previews, ["web:/u/quiet_fern"]);
  assert.deepEqual(pages.map(page => page.url), ["https://web-abc.example.dev/", "https://api-abc.example.dev/", "https://web-abc.example.dev/u/quiet_fern"]);
  const asked: string[] = [];
  const fetcher = (async (url: string) => (asked.push(String(url)), new Response("x", { status: String(url).endsWith("/u/quiet_fern") ? 500 : 200 }))) as unknown as typeof fetch;
  const requested = describePages(await requestPages(pages, { fetcher }));
  assert.equal(asked.length, 3);
  assert.equal(requested.failed, true);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-s6-more-")));
  mkdirSync(join(root, ".railway"), { recursive: true });
  writeFileSync(join(root, ".railway/railway.ts"), "export default {};\n");
  const before = process.env.RLOCAL_SANDBOX_TARGET;
  delete process.env.RLOCAL_SANDBOX_TARGET;
  process.env.RAILWAY_MCP_WORKSPACE = "1";
  const server = await import("../../mcp/server.ts");
  server.setWorkspaceChannels(() => new StandInDaemon({ "a.ts": "x\n" }));
  try {
    // A page that fails under a passing check leads the answer and makes it an error, as on the other paths.
    const lead = "In sandbox x. The check below ran on generation 3.";
    const bad = server.namedCheckResult({ lead, body: "Wiring: all 17 checks passed.", pages: requested, structured: {}, failed: false, askedPages: true, ranSaid: "", hadAddresses: true });
    assert.equal(bad.isError, true);
    assert.ok(bad.content[0]!.text.startsWith(requested.text), "the failing page leads");
    assert.match(bad.content[0]!.text, /Wiring: all 17 checks passed\./);
    assert.doesNotMatch(bad.content[0]!.text, /NOT requested|fresh has no effect/);
    const good = server.namedCheckResult({ lead, body: "Wiring: all 17 checks passed.", pages: { text: "Pages: 3 answered.", failed: false }, structured: {}, failed: false, askedPages: false, ranSaid: "RANSAID", hadAddresses: true });
    assert.notEqual(good.isError, true);
    assert.match(good.content[0]!.text, /Wiring: all 17 checks passed\.\nPages: 3 answered\.\nRANSAID$/);
    // No address listed, or the check failed: the pages asked for are said to be not requested, with which of the two.
    assert.match(server.namedCheckResult({ lead, body: "b", pages: { text: "", failed: false }, structured: {}, failed: false, askedPages: true, ranSaid: "", hadAddresses: false }).content[0]!.text, /NOT requested: the platform lists no public address/);
    assert.match(server.namedCheckResult({ lead, body: "b", pages: { text: "", failed: false }, structured: {}, failed: true, askedPages: true, ranSaid: "", hadAddresses: false }).content[0]!.text, /NOT requested: the check did not pass/);
    // Through the tools: the fork refuses, and fresh is answered.
    const forked = (await server.callTool("railway_fork", { cwd: root, sandbox: "launchpad-7e2d" })) as { content: Array<{ text: string }>; isError?: boolean };
    assert.equal(forked.isError, true);
    assert.match(forked.content[0]!.text, /^Nothing was forked\. You named sandbox "launchpad-7e2d"/);
    const checked = (await server.callTool("railway_check", { cwd: root, sandbox: "launchpad-7e2d", fresh: true })) as { content: Array<{ text: string }> };
    assert.match(checked.content[0]!.text, /Wiring: all 17 checks passed\.\nEvery probe was RUN NOW by the sandbox's own daemon at generation \d+ \(fresh=true asked for it\)/);
    assert.doesNotMatch(((await server.callTool("railway_check", { cwd: root, sandbox: "launchpad-7e2d" })) as { content: Array<{ text: string }> }).content[0]!.text, /fresh=true asked for it/);
    // The by-name check asks the platform's listing for the addresses and requests the pages there.
    const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
    assert.match(source, /previewsOfDomains\(\(await reach\(input\)\.catch\(\(\) => undefined\)\)\?\.facts\.domains\)/);
    assert.match(source, /const wanted = previews\.length \? pagesFor\(previews, input\.pages\) : \[\];/);
    assert.match(source, /const asked = wanted\.length \? \(early \?\? \(await requestSettled\(wanted\)\)\) : \[\];\n  const pages = wanted\.length \? describePages\(asked\)/);
    assert.match(source, /recordPages\(answer\.structuredContent, asked, early \? "with the check" : "after the check"\);/);
  } finally {
    delete process.env.RAILWAY_MCP_WORKSPACE;
    if (before !== undefined) process.env.RLOCAL_SANDBOX_TARGET = before;
    server.setWorkspaceChannels(undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- story S3: a start that went quiet, and a sandbox that stopped answering altogether --------------------------------

test("S3: a wait on a start that has gone quiet returns with what is known after a bound (120 s once the builds are over, 600 s during one), and a call made again waits a whole bound again", async () => {
  const { QUIET_AFTER_BUILD_S, QUIET_IN_BUILD_S, heardAt, ownLines, quietStep } = await import("../../mcp/remote.ts");
  const { quietWords } = await import("../../mcp/fanout.ts");
  assert.equal(QUIET_AFTER_BUILD_S, 120);
  assert.equal(QUIET_IN_BUILD_S, 600);
  // The client's log of the run, as it was: the last own line, then a "nothing from" line each minute.
  const log = ["Build", "  ✓  web        railpack · node 26.13                           built in 12m20s", "Start", "  ✓  router     3 routes on port 80                             1m52s", "  nothing from rlocal up in the sandbox for 61 s (it is still running there; its own steps are bounded inside)", "  nothing from rlocal up in the sandbox for 121 s (it is still running there; its own steps are bounded inside)", ""].join("\n");
  const written = 1_000_000_000;
  // Silent since the last OWN line: the file was just written, but by the client's own minute line.
  // The client's N is not the silence (it was seen to write "for 301 s" right after the start's own lines); what the file proves is: silent at least since the FIRST line of the trailing run.
  assert.equal(heardAt(log, written), written - 60_000);
  // The first live run's own log: "built", "Start", then one such line saying 301 s. Nothing is known to have been silent: not quiet.
  const live = ["Build", "  nothing from rlocal up in the sandbox for 241 s; the sandbox answers beside it: memory 1440 MB available of 2259 MB; swap 239 MB free of 255 MB; load 3.87 2.55 1.12;", "  ✓  api        railpack · bun 1.4, node 26.13                  built in 5m2s", "", "Start", "  nothing from rlocal up in the sandbox for 301 s; the sandbox answers beside it: memory 1460 MB available of 2259 MB; swap 214 MB free of 255 MB; load 5.45 3.26 1.46;", ""].join("\n");
  assert.equal(heardAt(live, written), written);
  assert.equal(quietStep({ heardAt: heardAt(live, written), now: written + 1000, building: false }).quiet, false);
  // S3's log, as it was: after the router line, a line a minute from 782 s to 1142 s: silent at least 360 s.
  const s3 = ["  ✓  router     3 routes on port 80                             1m52s", ...[782, 842, 902, 962, 1022, 1082, 1142].map(n => `  nothing from rlocal up in the sandbox for ${n} s (it is still running there; its own steps are bounded inside)`)].join("\n");
  assert.equal(heardAt(s3, written), written - 360_000);
  assert.equal(quietStep({ heardAt: heardAt(s3, written), now: written, building: false }).quiet, true);
  const { besideOf } = await import("../../mcp/remote.ts");
  assert.equal(besideOf(live), "memory 1460 MB available of 2259 MB; swap 214 MB free of 255 MB; load 5.45 3.26 1.46");
  assert.equal(besideOf(s3), undefined);
  assert.match(quietWords({ seconds: 360, bound: 120, step: "start", lines: [], beside: besideOf(live)! }, [], undefined), /The sandbox itself still answered beside it, as of the client's last look: memory 1460 MB available of 2259 MB/);
  assert.equal(heardAt("Start\n  ✓  router     3 routes on port 80\n", written), written);
  assert.deepEqual(ownLines(log, 2), ["Start", "  ✓  router     3 routes on port 80                             1m52s"]);
  // After the builds: not at 119 s, at 120 s.
  assert.equal(quietStep({ heardAt: 0, now: 119_000, building: false }).quiet, false);
  assert.deepEqual(quietStep({ heardAt: 0, now: 120_000, building: false }), { quiet: true, seconds: 120, bound: 120 });
  // During a build that prints nothing (the web build was silent for 12 minutes and ended well): only at 600 s.
  assert.equal(quietStep({ heardAt: 0, now: 599_000, building: true }).quiet, false);
  assert.equal(quietStep({ heardAt: 0, now: 600_000, building: true }).quiet, true);
  // Told at 130 s: the call made again does not return at once on the same silence, but after another whole bound; the seconds said are still since the last line.
  assert.equal(quietStep({ heardAt: 0, now: 131_000, building: false, toldAt: 130_000 }).quiet, false);
  assert.deepEqual(quietStep({ heardAt: 0, now: 250_000, building: false, toldAt: 130_000 }), { quiet: true, seconds: 250, bound: 120 });
  // A new line since: silence is counted from it.
  assert.equal(quietStep({ heardAt: 240_000, now: 250_000, building: false, toldAt: 130_000 }).quiet, false);
  // The words: not a verdict, the lines, what is not up, what to do, and what small is on a small sandbox.
  const said = quietWords({ seconds: 1142, bound: 120, step: "start", lines: ownLines(log, 2) }, [{ name: "web", state: "starting", detail: "waiting for /health" }], "2 vCPU / 2.2 GB");
  assert.match(said, /^RETURNED BECAUSE THE START HAS GONE QUIET, not because it ended: it has printed nothing new for at least 1142 s \(step: start/);
  assert.match(said, /Not up yet: web \(starting: waiting for \/health\)\./);
  assert.match(said, /Its last lines:\n  Start\n {4}✓  router/);
  assert.match(said, /railway_logs service="web"/);
  assert.match(said, /This sandbox is small \(2 vCPU \/ 2\.2 GB\)/);
  // Small is told by memory, as reported or as asked for: a medium has the same vCPUs and is not one; a sandbox made at 1 vCPU, when small was that, still is.
  const { smallSaid } = await import("../../mcp/fanout.ts");
  assert.deepEqual(["2 vCPU / 2.2 GB", "2 vCPU / 2 GB", "1 vCPU / 2.2 GB", "1 vCPU / 1.0 GB", "2 vCPU / 3.5 GB", "2 vCPU / 4.0 GB", "2 vCPU / 4 GB", "4 vCPU / 7.7 GB", undefined].map(smallSaid), [true, true, true, true, false, false, false, false, false]);
  assert.match(quietWords({ seconds: 130, bound: 120, step: "start", lines: [] }, [], "1 vCPU / 2.2 GB"), /This sandbox is small \(1 vCPU \/ 2\.2 GB\)/);
  assert.doesNotMatch(quietWords({ seconds: 130, bound: 120, step: "start", lines: [] }, [], "2 vCPU / 3.5 GB"), /small/);
  assert.match(said, /a larger sandbox, not more waiting/);
  assert.match(said, /Calling railway_status again keeps waiting: it returns when the start ends, or after another 120 s without a new line\./);
  assert.doesNotMatch(quietWords({ seconds: 130, bound: 120, step: "start", lines: [] }, [], "4 vCPU / 8.0 GB"), /small/);
  // The wait itself asks, and status passes one record per start.
  const remoteSource = readFileSync(new URL("../../mcp/remote.ts", import.meta.url), "utf8");
  assert.match(remoteSource, /const gone = up && options\.quiet \? quietOf\(site, fork, options\.quiet\.toldAt\) : undefined;/);
  const server = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(server, /quiet: quietTold\.get\(waitingOn\)!/);
});

test("S3: a sandbox that answers neither an exec nor any of its addresses is said as ONE fact, with what the platform says, what is and is not saved, and what the person can do; an address that answers is the other fact", async () => {
  const { Unreachable } = await import("../../mcp/remote.ts");
  const { sandboxSilence } = await import("../../mcp/server.ts");
  const box = { id: "7ec9aaaa-0000-4000-8000-000000000000", name: "launchpad-7ec9", environment: "env", domains: { api: "api-x.example.dev@8080", web: "web-x.example.dev@8081", canvas: "canvas-x.example.dev@8082" }, size: { cpu: 2, memoryMb: 2253 } };
  const error = new Unreachable(box as never, "no answer from the sandbox in 60 s");
  assert.equal(error.box, box);
  const asked: string[] = [];
  const dead = (async (url: string) => { asked.push(String(url)); throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } }); }) as unknown as typeof fetch;
  const said = await sandboxSilence(error, { fetcher: dead, listed: async () => [{ id: box.id, name: box.name, status: "RUNNING" }], captures: async () => [{ key: "before-refactor", createdAt: "2026-12-06T04:00:00Z", sourceSandboxId: box.id }, { key: "other", createdAt: "2026-12-06T05:00:00Z", sourceSandboxId: "someone-else" }] });
  assert.deepEqual(asked.sort(), ["https://api-x.example.dev/", "https://web-x.example.dev/"], "the services' addresses, never the canvas page");
  assert.match(said, /^THE SANDBOX ITSELF HAS STOPPED ANSWERING, not one service: sandbox launchpad-7ec9 \(7ec9aaaa\) did not answer the request to look inside it \(no answer from the sandbox in 60 s\), and none of its 2 public addresses gave any HTTP answer \(api: ECONNRESET; web: ECONNRESET\)\./);
  assert.match(said, /The platform still lists it as RUNNING: it exists, and is not answering\./);
  assert.match(said, /It is small \(2 vCPU \/ 2\.2 GB\)/);
  assert.match(said, /Running out of memory is the likely cause here; that was not read from the machine/);
  assert.match(said, /What is saved: commits already exported from it .* and the disk the environment holds of it: "before-refactor" \(2026-12-06 04:00 UTC\)\./);
  assert.doesNotMatch(said, /"other"/);
  assert.match(said, /What is NOT known to be saved: edits and commits made in it since, and its data\./);
  assert.match(said, /railway_down and then railway_up target="sandbox" size="medium"/);
  assert.match(said, /Ask the person before destroying it/);
  // No capture listed, and the platform could not be asked: each is said as that.
  const bare = await sandboxSilence(error, { fetcher: dead, listed: async () => undefined, captures: async () => [] });
  assert.match(bare, /Whether the platform still lists it could not be asked just now\./);
  assert.match(bare, /nothing else: the environment lists no save or capture of it/);
  // One address answers (any status): the services run; it is the exec that did not answer.
  const half = (async (url: string) => { if (String(url).includes("web-")) throw new Error("fetch failed"); return new Response("x", { status: 502 }); }) as unknown as typeof fetch;
  const other = await sandboxSilence(error, { fetcher: half, listed: async () => undefined, captures: async () => undefined });
  assert.match(other, /did not answer the request to look inside it .*, but its addresses do answer \(api 502\): the services are running/);
  assert.doesNotMatch(other, /STOPPED ANSWERING/);
  // No public address to ask: nothing is added, and the caller's own words stand.
  assert.equal(await sandboxSilence(new Unreachable({ id: "x", domains: {} } as never, "exit 1"), { fetcher: dead }), "");
  // Every tool's failure passes the one place that asks.
  assert.match(readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8"), /const silent = error instanceof remote\.Unreachable \? await sandboxSilence\(error\)\.catch\(\(\) => ""\) : "";/);
});

test("S3: where a size is chosen the tool says what small is, what did not fit in it, and what the default is; the skill says the same in a line", async () => {
  process.env.RAILWAY_MCP_WORKSPACE = "1";
  const server = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  const { SMALL_IS, SMALL_SEEN } = await import("../../mcp/fanout.ts");
  const { SANDBOX_SIZES } = await import("../../src/sandbox.ts");
  delete process.env.RAILWAY_MCP_WORKSPACE;
  // Decision smallest-sandbox-is-two-vcpu: no size is 1 vCPU; small keeps its memory, so what a host holds is unchanged.
  assert.deepEqual(SANDBOX_SIZES, { small: { cpu: 2, memoryGB: 2 }, medium: { cpu: 2, memoryGB: 4 }, large: { cpu: 4, memoryGB: 8 } });
  assert.ok(Object.values(SANDBOX_SIZES).every(size => size.cpu >= 2));
  assert.match(SMALL_IS, /small is 2 vCPU \/ 2 GB as asked for \(the machine itself reports about 2\.2 GB\)/);
  assert.doesNotMatch(server, /1 vCPU/, "nothing the server says names a 1 vCPU size");
  // A size is named by its memory, since small and medium have the same vCPUs: as asked for, and as the machine reports it. One made at 1 vCPU is a small.
  const { sizeNameOf, forkResources } = await import("../../src/sandbox.ts");
  assert.deepEqual([{ cpu: 2, memoryGB: 2 }, { cpu: 2, memoryGB: 4 }, { cpu: 4, memoryGB: 8 }, { cpu: 2, memoryMb: 2259 }, { cpu: 2, memoryMb: 3539 }, { cpu: 2, memoryMb: 4051 }, { cpu: 4, memoryMb: 7900 }, { cpu: 1, memoryGB: 2 }, { cpu: 1, memoryMb: 2259 }, { cpu: 1, memoryMb: 990 }, undefined].map(sizeNameOf), ["small", "medium", "large", "small", "medium", "medium", "large", "small", "small", "small", undefined]);
  // Many forks of a medium or large base are small; of a small base (today's, or one made at 1 vCPU) they are the base's size, which is small.
  assert.match(server, /const baseSize = sizeNameOf\(saved\.requested \?\? saved\.size\);/);
  assert.match(server, /const size = given \?\? \(count > 4 && baseSize !== undefined && baseSize !== "small" \? "small" : undefined\);/);
  // What a fork asks for: the size named; else what its source was asked for; else what its source reported. Never 1 vCPU: a source made at 1 vCPU gives today's small.
  assert.deepEqual(forkResources("small", { requested: { cpu: 4, memoryGB: 8 } }), { cpu: 2, memoryGB: 2 });
  assert.deepEqual(forkResources(undefined, { requested: { cpu: 2, memoryGB: 4 }, size: { cpu: 2, memoryMb: 3539 } }), { cpu: 2, memoryGB: 4 });
  assert.deepEqual(forkResources(undefined, { size: { cpu: 2, memoryMb: 2259 } }), { cpu: 2, memoryGB: 2 });
  assert.deepEqual(forkResources(undefined, { size: { cpu: 4, memoryMb: 7900 } }), { cpu: 4, memoryGB: 8 });
  assert.deepEqual(forkResources(undefined, { requested: { cpu: 1, memoryGB: 2 } }), { cpu: 2, memoryGB: 2 });
  assert.deepEqual(forkResources(undefined, { size: { cpu: 1, memoryMb: 2259 } }), { cpu: 2, memoryGB: 2 });
  assert.equal(forkResources(undefined, {}), undefined, "nothing known of the source: the platform's own choice, as before");
  assert.match(SMALL_SEEN, /^Seen once in a small sandbox: building a web front end while the other services were running took over 12 minutes/);
  // railway_up's size and railway_fork's size both carry them; the default is said where it is chosen.
  assert.equal(server.split("${SMALL_IS}").length - 1, 2);
  assert.equal(server.split("${SMALL_SEEN}").length - 1, 2);
  assert.match(server, /Leave it out for the default, large: builds are several times faster on it, and a build needs memory beside the services already running\./);
  assert.match(server, /A fork in which an edit must REBUILD a front end beside the running services needs medium or more\./);
  assert.doesNotMatch(server, /Use small unless what you run in each fork needs more/);
  const skill = readFileSync(new URL("../../mcp/skill/railway/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /`size`: leave it out \(large\); small \(2 vCPU \/ 2 GB\) may not fit a web build\./);
});

test("the door's local port belongs to the one host identity it was first opened for: the same sandbox reopened keeps its port, a copy never gets a port another identity had, and every copy's open says the host lists it as NEW", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { NEW_ENTRY, chooseDoorPort, describeCopy, describeDoorPort, doorPortAllowed, doorPortOf, noteDoor, readDoorRecord, writeDoorRecord } = await import("../../mcp/open.ts");
  const at = "2026-12-06T05:00:00Z";
  let record = noteDoor({}, 49001, "sandbox-old", at, "launchpad-88b3");
  const free = (ports: number[]) => { const left = [...ports]; return async () => left.shift()!; };
  // The same identity reopened: its own port, kept, when it is free.
  assert.deepEqual(await chooseDoorPort({ record, identity: "sandbox-old", isFree: async () => true, freePort: free([50000]) }), { port: 49001, kept: true });
  // Its port is held by something else right now: a new one, and never one another identity had.
  record = noteDoor(record, 49002, "sandbox-other", at);
  assert.deepEqual(await chooseDoorPort({ record, identity: "sandbox-old", isFree: async () => false, freePort: free([49002, 49001, 49003]) }), { port: 49003, kept: false });
  // A resume: a new identity. The system offers the old sandbox's port first (it is free: the old door is gone); it is passed over.
  const resumed = await chooseDoorPort({ record, identity: "sandbox-resumed", isFree: async () => true, freePort: free([49001, 49002, 49010]) });
  assert.deepEqual(resumed, { port: 49010, kept: false });
  record = noteDoor(record, resumed.port, "sandbox-resumed", at, "launchpad-1f00");
  assert.equal(doorPortOf(record, "sandbox-resumed"), 49010);
  assert.equal(doorPortOf(record, "sandbox-old"), 49001, "the earlier identity's port stays its own, for good");
  assert.equal(doorPortAllowed(record, 49001, "sandbox-resumed"), false);
  assert.equal(doorPortAllowed(record, 49001, "sandbox-old"), true);
  assert.equal(doorPortAllowed(record, 49999, "anyone"), true);
  // A port asked for outright that another identity had is refused in words, and recording over one throws: never overwritten.
  await assert.rejects(chooseDoorPort({ record, identity: "sandbox-resumed", isFree: async () => true, freePort: free([]), asked: 49001 }), /Local port 49001 was opened for another sandbox \(launchpad-88b3\)[\s\S]*Leave the port out/);
  assert.deepEqual(await chooseDoorPort({ record, identity: "sandbox-old", isFree: async () => true, freePort: free([]), asked: 49001 }), { port: 49001, kept: true });
  assert.throws(() => noteDoor(record, 49001, "sandbox-resumed", at), /never opened on it/);
  assert.equal(record["49001"]!.identity, "sandbox-old");
  // The record is one file, and a missing or broken one is an empty record.
  const dir = mkdtempSync(join(tmpdir(), "rlocal-doors-"));
  try {
    assert.deepEqual(readDoorRecord(join(dir, "none.json")), {});
    writeDoorRecord(record, join(dir, "sub", "doors.json"));
    assert.deepEqual(readDoorRecord(join(dir, "sub", "doors.json")), record);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // The words: a kept port reconnects by itself; a copy on a new port is a NEW environment, with the way to remove the dead entry.
  assert.match(describeDoorPort({ port: 49001, kept: true }, false), /the port this same sandbox was opened on before: the host application reconnects to its existing entry by itself\./);
  const fresh = describeDoorPort(resumed, true);
  assert.match(fresh, /Opened on local port 49010, a port no sandbox was opened on from this machine before\. The host application will list this as a NEW environment; the entry of the sandbox it continues stays dead: remove it there \(More actions, Remove from this device…\)\./);
  assert.doesNotMatch(describeDoorPort({ port: 49020, kept: false }, false), /NEW environment/);
  // railway_open says it for every copy, and not for a sandbox that is not one.
  const prepared = { guard: "present", agents: ["claude"], login: true, deps: "present", serverLoads: true, registered: "claude", note: true, warm: true, repo: true, hostState: ["t3"] } as never;
  for (const copy of ["fork", "template", "resume"] as const) assert.ok(describeCopy({ sandboxId: "s", environmentId: "e", projectDir: "/work/p", copy }, prepared).includes(NEW_ENTRY), copy);
  assert.ok(!describeCopy({ sandboxId: "s", environmentId: "e", projectDir: "/work/p" }, prepared).includes(NEW_ENTRY));
});

test("what the daemon says of a sandbox as an agent's home leads railway_open and railway_status: a turn nobody carries out, and a machine too small, each as given, with what the person can do", async () => {
  const { describeHome, describeOpen, homeStateOf } = await import("../../mcp/open.ts");
  const { HOME_NEEDS } = await import("../../mcp/fanout.ts");
  // The daemon's fields, as src/workspace-server.ts gives them in /state.
  const daemon = readFileSync(new URL("../../src/workspace-server.ts", import.meta.url), "utf8");
  assert.match(daemon, /orphanedTurns: orphaned/);
  assert.match(daemon, /homeFit: fit/);
  const turn = "t3's state shows a turn in flight (thread 4f1c, since 2026-12-06T06:08:00.000Z) and its server is not running on this machine: nothing is carrying it out.";
  const fit = "this small sandbox has 2,259 MB and an agent lives in it; a home of 2,259 MB carrying a host's server, an agent and a project's services ran out of memory and had every process in it killed; a home needs a medium sandbox (2 vCPU / 4 GB) or larger";
  const state = { where: { applied: 3 }, orphanedTurns: [turn, "", 7], homeFit: fit };
  assert.deepEqual(homeStateOf(state), { orphanedTurns: [turn], homeFit: fit });
  assert.deepEqual(homeStateOf({ where: {} }), {});
  assert.deepEqual(homeStateOf(undefined), {});
  assert.equal(describeHome({}, "open"), "");
  const open = describeHome(homeStateOf(state), "open");
  assert.match(open, new RegExp(`^NOTHING IS CARRYING OUT A TURN: ${turn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n`));
  assert.match(open, /What to do: open the sandbox in the host application now \(the steps below\), so that the host's server starts there\. Until then the thread's turn will go on reading as running in the host application, and nothing is working on it; tell the person that\./);
  assert.match(open, new RegExp(`\nTOO SMALL TO BE AN AGENT'S HOME: ${fit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\. A sandbox's size cannot be changed`));
  assert.match(describeHome(homeStateOf(state), "status"), /What to do: open the sandbox in the host application again \(railway_open says how\)/);
  // First in railway_open's result, before anything else it says.
  const prepared = { guard: "present", agents: ["claude"], login: true, deps: "present", serverLoads: true, registered: "claude", note: true, warm: true, repo: true } as never;
  const target = { sandboxId: "2c19784f-0000-4000-8000-000000000000", environmentId: "e", name: "launchpad-88b3", projectDir: "/work/launchpad" };
  const whole = describeOpen(target, prepared, { ms: 1200 }, undefined, undefined, undefined, homeStateOf(state));
  assert.ok(whole.startsWith("NOTHING IS CARRYING OUT A TURN: "));
  assert.ok(whole.indexOf("TOO SMALL TO BE AN AGENT'S HOME") < whole.indexOf("Sandbox launchpad-88b3"));
  assert.ok(describeOpen(target, prepared, { ms: 1200 }).startsWith("Sandbox launchpad-88b3"), "nothing is added when the daemon says neither");
  // railway_open asks after the host is registered (the size is judged only then); status puts it before the home line; the by-name status too.
  const server = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.ok(server.indexOf("const registered = await registerHost(") < server.indexOf("const asHome: HomeState = channel ? homeStateOf("));
  assert.match(server, /answer\.content\[0\]\.text = \[homeSaid, lead, answer\.content\[0\]\.text, devSaid\]\.filter\(Boolean\)\.join\("\\n"\);/);
  assert.match(server, /homeSaid = describeHome\(homeStateOf\(state\), "status", ours \? undefined : nameOf\(facts\)\);/);
  // Before a home exists, where the size is chosen: one clause, said as seen once.
  assert.match(HOME_NEEDS, /^A sandbox that an agent runs inside \(opened with railway_open\) needs medium or more: seen once, a small \(then 1 vCPU \/ 2\.2 GB\) with T3's server, the agent and a five-service slice ran out of memory and CPU/);
  assert.match(server, /\$\{SMALL_SEEN\}\. \$\{HOME_NEEDS\}\. A size cannot be changed afterwards/);
  // Nothing here assumes the feed's period: a failure is believed on two writes that differ, whatever their distance.
  const { failingStep } = await import("../../mcp/remote.ts");
  assert.equal(failingStep({ at: "2026-12-06T07:00:00Z", names: "api" }, { at: "2026-12-06T07:00:10Z", names: "api" }, undefined).report, true);
  assert.doesNotMatch(readFileSync(new URL("../../mcp/remote.ts", import.meta.url), "utf8"), /every\s+\*?\s*2\.5 s/);
});

test("railway_down says where the work is truthfully: commits on the branch, what was not committed in the snapshot ref beside it (seen live: the branch alone did not hold an uncommitted edit)", async () => {
  const { describeLeft, wipRef } = await import("../../mcp/workspace.ts");
  assert.equal(wipRef("rlocal-f83f5e95/launchpad-1aa5-sweep-1"), "refs/rlocal/f83f5e95/wip/launchpad-1aa5-sweep-1");
  // The exporter's own layout.
  assert.match(readFileSync(new URL("../../src/export.ts", import.meta.url), "utf8"), /refs\/rlocal\/<id8>\/wip\/<branch>\s+the work in progress on that branch/);
  const said = describeLeft([{ label: "sweep-1", branch: "rlocal-f83f5e95/launchpad-1aa5-sweep-1", exported: true }]);
  assert.match(said, /^The work is in your repository as the branch rlocal-f83f5e95\/launchpad-1aa5-sweep-1 \(fork sweep-1\): remote-tracking branches, exported before the delete/);
  assert.match(said, /A branch holds the COMMITS made there; what was changed and NOT committed is not on it: it is one snapshot commit beside it, refs\/rlocal\/f83f5e95\/wip\/launchpad-1aa5-sweep-1 \(git diff rlocal-f83f5e95\/launchpad-1aa5-sweep-1 refs\/rlocal\/f83f5e95\/wip\/launchpad-1aa5-sweep-1 shows it; there is no such ref when nothing was uncommitted\)\./);
  assert.equal(describeLeft([{ label: "base" }]), "");
});

test("a daemon that answers and does not serve is never said to be not answering: its lock and why, in the client's own form, on every channel; and what held its loop is said from a second up", async () => {
  const { lockWords, lockedWords } = await import("../../mcp/workspace.ts");
  const { lockLine } = await import("../../src/apply-client.ts");
  const { describeBlocks, describeHome, homeStateOf } = await import("../../mcp/open.ts");
  const { doingWords } = await import("../../mcp/sandboxes.ts");
  const { sendUp } = await import("../../mcp/inside.ts");
  // The same words as the client's, for the shapes the daemon gives.
  const preparing = { lock: "preparing", step: { n: 0, what: "this disk is a copy of aaaaaaaa: waiting for the ready procedure" } };
  const failed = { lock: "failed", step: { n: 2, what: "install the isolation guard and verify it", reason: "nft is missing" } };
  for (const reply of [preparing, failed, { lock: "sealed" }, { lock: "open" }, {}]) assert.equal(lockWords(reply), lockLine(reply as never));
  assert.equal(lockWords(preparing), "its lock is preparing (this disk is a copy of aaaaaaaa: waiting for the ready procedure)");
  // A refusal with a lock: "answers, but", what was not done, what lifts it. With none: the caller's own words stand.
  const said = lockedWords("in sandbox launchpad-88b3 (2c19784f)", "/read", { error: "not ready", ...preparing })!;
  assert.match(said, /^The workspace daemon in sandbox launchpad-88b3 \(2c19784f\) answers, but its lock is preparing \(this disk is a copy of aaaaaaaa: waiting for the ready procedure\): it did not serve \/read, and nothing was read, changed or run\. It is being made ready and opens by itself/);
  assert.doesNotMatch(said, /not answering|did not answer|No workspace daemon/);
  assert.match(lockedWords("x", "/edit", failed)!, /its lock is failed \(step 2: install the isolation guard and verify it: nft is missing\)[^\n]*can only be destroyed/);
  assert.match(lockedWords("x", "/run", { lock: "sealed" })!, /sealed for a fork or a save/);
  assert.match(lockedWords("x", "/run", { lock: "closing" })!, /closing is final/);
  assert.equal(lockedWords("x", "/run", { error: "no" }), undefined);
  assert.equal(lockedWords("x", "/run", { lock: "open" }), undefined);
  // The three channels use it: a sandbox by name or record, the daemon on this machine, the relay from inside.
  assert.match(readFileSync(new URL("../../mcp/sandboxes.ts", import.meta.url), "utf8"), /const locked = answer\.status !== 200 \? lockedWords\(`in sandbox \$\{who\}`, route, answer\.reply\) : undefined;\n\s*if \(locked\) throw new Error\(locked\);/);
  assert.match(readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8"), /const locked = answer\.status !== 200 \? lockedWords\("for this directory", route, answer\.reply\) : undefined;/);
  const relayed = await sendUp({ tool: "railway_fork", arguments: {} }, async () => ({ status: 503, reply: { error: "not ready", ...preparing } }));
  assert.equal(relayed.isError, true);
  assert.match(relayed.content[0]!.text, /^railway_fork: The workspace daemon of this sandbox answers, but its lock is preparing/);
  assert.doesNotMatch(relayed.content[0]!.text, /not answering|the relay refused/);
  // The relay's own answers are untouched: nobody attached, and no daemon at all.
  assert.match((await sendUp({ tool: "railway_fork", arguments: {} }, async () => ({ status: 503, reply: { noClient: true } }))).content[0]!.text, /No client is attached/);
  assert.match((await sendUp({ tool: "railway_fork", arguments: {} }, async () => undefined)).content[0]!.text, /is not answering/);
  // The listing: a row whose daemon answered with its lock is not "did not answer".
  const row = doingWords({ status: "RUNNING", doing: { error: said } });
  assert.equal(row, "its workspace daemon answers, but its lock is preparing (this disk is a copy of aaaaaaaa: waiting for the ready procedure)");
  assert.match(doingWords({ status: "RUNNING", doing: { error: "socket hang up" } }), /did not answer \(socket hang up\)/);
  // /state: the lock, and loop.blocks from a second up, lead railway_open and railway_status with the rest.
  const state = { where: {}, lock: "preparing", step: preparing.step, loop: { lagMs: 3, blocks: [{ at: 1, ms: 150, what: "docker ps", where: "src/a.ts:1" }, { at: 2, ms: 2310, what: "docker compose version", where: "src/isolation.ts:188" }, { at: 3, ms: 1200, what: "nft list ruleset", where: "src/isolation.ts:90" }, { bad: true }] } };
  const home = homeStateOf(state);
  assert.equal(home.lock, "its lock is preparing (this disk is a copy of aaaaaaaa: waiting for the ready procedure)");
  assert.equal(home.blocks?.length, 3);
  const lines = describeHome(home, "status");
  assert.match(lines, /^The sandbox's workspace daemon answers, but its lock is preparing \([^)]*\): it serves no read, edit or run until that is lifted\.\n/);
  assert.match(lines, /The sandbox's daemon was held by 2 slow calls of its own in the last five minutes, and answers nothing while one runs \(a tool call, an edit included, waits behind it\): docker compose version 2\.3 s \(src\/isolation\.ts:188\); nft list ruleset 1\.2 s \(src\/isolation\.ts:90\)\./);
  assert.doesNotMatch(lines, /docker ps/);
  assert.equal(describeBlocks([{ ms: 999, what: "docker ps" }]), "");
  assert.equal(describeHome(homeStateOf({ where: {}, lock: "open", loop: { lagMs: 1 } }), "open"), "");
  // The daemon's field, as it gives it.
  assert.match(readFileSync(new URL("../../src/workspace-server.ts", import.meta.url), "utf8"), /blocks: slowSyncCalls\(\)/);
});

test("railway_open judges the tools for the agent inside by STARTING the server and getting initialize and tools/list answered: a tree of empty files is reinstalled once from clean, a server that still does not answer is never 'done', and nothing is registered for it", async () => {
  const { spawnSync } = await import("node:child_process");
  const { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { dirname, join } = await import("node:path");
  const { describeOpen, registerStepScript, serverStepScript } = await import("../../mcp/open.ts");
  const repo = realpathSync(new URL("../..", import.meta.url).pathname);
  const target = { sandboxId: "2c19784f-0000-4000-8000-000000000000", environmentId: "e", name: "launchpad-88b3", projectDir: "/work/launchpad" };
  // A scratch /opt/rlocal: this server's own source, and a node_modules whose files all exist and are all EMPTY (as the home that was seen).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-open-probe-")));
  const env = { ...process.env, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
  const empty = (): number => {
    rmSync(join(dir, "node_modules"), { recursive: true, force: true });
    let files = 0;
    const walk = (from: string, to: string): void => {
      mkdirSync(to, { recursive: true });
      for (const name of readdirSync(from)) {
        if (statSync(join(from, name)).isDirectory()) walk(join(from, name), join(to, name));
        else (writeFileSync(join(to, name), ""), (files += 1));
      }
    };
    walk(join(repo, "node_modules/@modelcontextprotocol/sdk"), join(dir, "node_modules/@modelcontextprotocol/sdk"));
    return files;
  };
  try {
    for (const part of ["mcp", "src", "package.json"]) cpSync(join(repo, part), join(dir, part), { recursive: true });
    assert.ok(empty() > 100, "a tree of empty files where the dependency should be");
    const run = (install: string) => spawnSync("/bin/sh", ["-c", `${serverStepScript(target, { toolDir: dir, install })}\necho "SERVER_OK=$SERVER_OK"\necho __open_done`], { encoding: "utf8", env }).stdout;
    // The directory exists, so the old judgement said "present" and went on. Now: it does not start; a reinstall from clean cannot be made either.
    const bad = run("false");
    assert.match(bad, /^__deps failed$/m);
    assert.match(bad, /^__server fails \d+ \S.*$/m);
    assert.match(bad, /^SERVER_OK=0$/m);
    assert.doesNotMatch(bad, /__server answers/);
    const stuck = parsePrepared(`__guard present\n__agents claude \n__login ok\n${bad}\n__registered stale\n__note written\n__host warm\n__repo yes\n__open_done`)!;
    assert.equal(stuck.serverLoads, false);
    assert.ok(stuck.server?.error, "the server's own error is kept");
    const said = describeOpen(target, stuck, { ms: 1000 });
    assert.match(said, /NOT DONE {2}the railway tools for the agent inside: this server does NOT start there and its dependency could not be installed: \S/);
    assert.match(said, /NOT DONE {2}NOT registered now: the server does not start there\. A registration named railway-dev from before is still in the sandbox and was left as it is/);
    assert.doesNotMatch(said, /done {2}registered with Claude Code|done {2}the railway tools/);
    assert.match(describeOpen(target, { ...stuck, registered: "not-started" }, { ms: 1 }), /NOT DONE {2}not registered: the server does not start there/);
    // The same tree with an install that works (here: the real node_modules, linked): removed, installed from clean, asked again, and it answers.
    assert.ok(empty() > 100);
    const fixed = run(`ln -s ${JSON.stringify(join(repo, "node_modules"))} node_modules`);
    assert.match(fixed, /^__deps reinstalled$/m);
    assert.match(fixed, /^__server first \d+ \S.*$/m);
    assert.match(fixed, /^__server answers \d+ \d+ tools$/m);
    assert.match(fixed, /^SERVER_OK=1$/m);
    const mended = parsePrepared(`__guard present\n__agents claude \n__login ok\n${fixed}\n__registered claude\n__note written\n__host warm\n__repo yes\n__open_done`)!;
    assert.equal(mended.serverLoads, true);
    assert.ok(mended.server!.tools! > 5 && mended.server!.first);
    assert.match(describeOpen(target, mended, { ms: 1000 }), /done {2}the railway tools for the agent inside: this server starts there and answered initialize and tools\/list \(\d+ tools, \d+\.\d s for the asking\) \(its dependency was REINSTALLED from clean: what was there did not start \(\S/);
    // A good tree: nothing is reinstalled, and the time the asking adds is in the result.
    const good = run("false");
    assert.match(good, /^__deps present$/m);
    assert.match(good, /^__server answers \d+ \d+ tools$/m);
    assert.doesNotMatch(good, /__server first/);
    // The registration is made only when the server answered; otherwise what is found is said and left.
    const register = registerStepScript(target);
    assert.match(register, /elif \[ "\$SERVER_OK" = 1 \]; then claude mcp remove --scope user railway-dev[^\n]*claude mcp add-json --scope user railway-dev/);
    assert.match(register, /elif claude mcp get railway-dev >\/dev\/null 2>&1; then echo "__registered stale"; else echo "__registered not-started"; fi$/);
    const script = prepareScript(target, "n");
    assert.ok(script.indexOf("__server answers") < script.indexOf("claude mcp add-json"), "asked before it is registered");
    assert.doesNotMatch(script, /await import\("\.\/mcp\/server\.ts"\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("door A S6: a page belongs to a check by name only if its service is in the sandbox's slice; one left out by design is listed in one line as not in this sandbox and never as a failure", async () => {
  const { pagesInSlice, notInSandboxLine, previewsOfDomains } = await import("../../mcp/sandboxes.ts");
  const { describePages, pagesFor } = await import("../../mcp/pages.ts");
  const listed = previewsOfDomains([
    { prefix: "web", port: 8080, domain: "web-abc.example.dev" },
    { prefix: "api", port: 8081, domain: "api-abc.example.dev" },
    { prefix: "unfurl", port: 8082, domain: "unfurl-abc.example.dev" },
    { prefix: "canvas", port: 4400, domain: "canvas-abc.example.dev" },
  ]);
  // The slice is api and web: unfurl is off, by the slice's own list and by its service's state.
  for (const feed of [{ slice: { off: ["unfurl", "worker"] }, services: [] }, { services: [{ name: "Unfurl", key: "unfurl", state: "off" }, { name: "web", key: "web", state: "running" }] }]) {
    const inSlice = pagesInSlice(listed, feed);
    assert.deepEqual(inSlice.previews.map(each => each.name), ["web", "api", "canvas"]);
    assert.deepEqual([inSlice.out, inSlice.known], [["unfurl"], true]);
    assert.ok(!pagesFor(inSlice.previews, ["/u/ada", "unfurl:/x"]).some(page => /unfurl/.test(page.url)), "no page of a service that is off is requested, named or not");
    assert.equal(notInSandboxLine(inSlice.out), "Not in this sandbox (left out of its slice by design, so its address was not requested and is no failure): unfurl.");
  }
  assert.equal(notInSandboxLine([]), "");
  // What the agent is told: the wiring's verdict, the pages of what runs, the one line; no error and no FAILS.
  const server = await import("../../mcp/server.ts");
  const answered = describePages([{ service: "web", url: "https://web-abc.example.dev/", status: 200, ms: 5 }, { service: "api", url: "https://api-abc.example.dev/", status: 200, ms: 5 }]);
  const result = server.namedCheckResult({ lead: "In sandbox launchpad-7e2d.", body: "Wiring: all 17 checks passed.", pages: { ...answered, text: [answered.text, notInSandboxLine(["unfurl"])].join("\n") }, structured: {}, failed: false, askedPages: false, ranSaid: "", hadAddresses: true });
  assert.equal(result.isError, undefined);
  const said = result.content[0]!.text;
  assert.doesNotMatch(said, /A PAGE A PERSON WOULD OPEN FAILS|502|unfurl-abc/);
  assert.match(said, /Wiring: all 17 checks passed\.[\s\S]*Not in this sandbox \(left out of its slice by design[^\n]*\): unfurl\.$/);
  // The slice could not be read: nothing is dropped, and a page that does not answer is said but not counted, with why.
  const unknown = pagesInSlice(listed, undefined);
  assert.deepEqual([unknown.previews.length, unknown.out, unknown.known], [4, [], false]);
  const unjudged = describePages([{ service: "web", url: "https://web-abc.example.dev/", status: 200, ms: 5 }, { service: "unfurl", url: "https://unfurl-abc.example.dev/", status: 502, ms: 5 }], { unjudged: "which services this sandbox runs could not be read." });
  assert.equal(unjudged.failed, false);
  assert.match(unjudged.text, /^A page did not answer \(unfurl 502\), and that is NOT counted as a failure here: which services this sandbox runs could not be read\./);
  // A service that IS in the slice and answers 5xx still fails the check, as before.
  assert.equal(describePages([{ service: "web", url: "https://web-abc.example.dev/", status: 502, ms: 5 }]).failed, true);
});

test("production's public addresses are read without asking the platform: the domains the Railway file declares, then the environment's record on this machine; neither is no address, said in one line", async () => {
  const server = await import("../../mcp/server.ts");
  const { describeAddresses } = await import("../../mcp/ship.ts");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const stateDir = mkdtempSync(join(tmpdir(), "rlocal-addresses-"));
  try {
    const evaluated = { project: { resources: [{ name: "web", type: "service", source: { rootDirectory: "apps/web" }, deploy: { healthcheckPath: "/healthz" }, networking: { serviceDomains: { "web-production.example.app": { port: 8080 } }, customDomains: { "launchpad.example.com": null } } }, { name: "api", type: "service", source: { rootDirectory: "apps/api" } }, { name: "db", type: "database" }] } };
    const site = { evaluated, stateDir } as unknown as Parameters<typeof server.productionAddresses>[0];
    assert.deepEqual(server.productionAddresses(site), [
      { service: "web", url: "https://web-production.example.app", from: "the Railway file", root: "apps/web", health: "/healthz" },
      { service: "web", url: "https://launchpad.example.com", from: "the Railway file", root: "apps/web", health: "/healthz" },
    ]);
    // The record a start from an environment keeps: only names and domains are taken; a variable in it never appears.
    writeFileSync(join(stateDir, "environment.json"), JSON.stringify({ services: [{ name: "api", variables: { SECRET: "hunter2secret" }, serviceDomains: [{ domain: "api-production.example.app" }], customDomains: [] }, { name: "web", serviceDomains: [{ domain: "web-production.example.app" }] }] }));
    const both = server.productionAddresses(site);
    assert.deepEqual(both.at(-1), { service: "api", url: "https://api-production.example.app", from: "the environment's record on this machine", root: "apps/api" });
    assert.equal(both.length, 3, "an address both name is listed once");
    assert.doesNotMatch(JSON.stringify(both) + describeAddresses(both), /hunter2secret/);
    assert.match(describeAddresses(both), /api https:\/\/api-production\.example\.app \(from the environment's record on this machine\)/);
    assert.deepEqual(server.productionAddresses({ evaluated: { project: { resources: [] } }, stateDir: join(stateDir, "none") } as unknown as Parameters<typeof server.productionAddresses>[0]), []);
    assert.match(describeAddresses([]), /^No public address of production is known to this tool .*ask the person for its address\.$/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("live run 3: a listing whose bounded time runs out still gives the platform's list, each sandbox said to be not asked, and never says a daemon did not answer", async () => {
  const server = await import("../../mcp/server.ts");
  const live = [{ id: "ac82e2b5-0000-0000-0000-000000000000", name: "launchpad-f42b", status: "RUNNING", sourceSandboxId: null }, { id: "bbbbbbbb-0000-0000-0000-000000000000", name: "launchpad-f42b-in-1", status: "RUNNING", sourceSandboxId: "ac82e2b5-0000-0000-0000-000000000000" }];
  const said = server.lateListing(live as never, { "ac82e2b5-0000-0000-0000-000000000000": "base" }, 8000, false);
  assert.match(said, /launchpad-f42b \(ac82e2b5\) \[started from this checkout\]: its workspace daemon was not asked/);
  assert.match(said, /launchpad-f42b-in-1 \(bbbbbbbb\): fork of launchpad-f42b[^\n]*; its workspace daemon was not asked/);
  assert.match(said, /\nThis is the platform's list only: what each sandbox is doing \(branch, generation\) was not read, because asking them took more than 8 s\. railway_status again/);
  assert.doesNotMatch(said, /did not answer|not answering/);
  assert.match(server.lateListing(undefined, {}, 8000, false), /^The environment's sandboxes were not listed: asking took more than 8 s/);
});

test("door B S3 run 2: a result returned while a generation is building ENDS with which generation the addresses still answer and how to ask for the new one (edit, write, run, up, status); a waiting status waits for the build", async () => {
  const { buildingLine } = await import("../../mcp/workspace.ts");
  const server = await import("../../mcp/server.ts");
  const sandbox = { id: "db374178-b1ef-4786-b138-44b764a8eb4b", name: "launchpad-ab55" };
  const line = buildingLine({ sandbox, branch: "launchpad-ab55", generation: 4, applied: 3 });
  assert.equal(line, "Generation 4 is building: the public addresses still answer generation 3 until it is live, so a request you make yourself now (curl, a browser) reads the OLD code. Ask through railway_run (it waits for the build) or wait with railway_status, then look. Any answer's X-Rlocal-Generation header (curl -i) says which generation gave it.");
  assert.equal(buildingLine({ sandbox, branch: "b", generation: 4, applied: 4 }), "", "live: nothing to say");
  assert.equal(buildingLine({ sandbox, branch: "b", generation: 4, applied: 3, failed: { generation: 4 } } as never), "", "a failed build is said as the failure, not as building");
  assert.equal(buildingLine(undefined), "");
  assert.match(buildingLine({ branch: "main", generation: 2, applied: 1 }), /^Generation 2 is building: the addresses still answer generation 1/);
  // Per service, from /state.services: the words agree with what a curl to each then gets.
  const at4 = { sandbox, branch: "b", generation: 4, applied: 3 };
  assert.match(buildingLine(at4, { web: 3, api: 4 }), /^Generation 4 is building; api is at 4, web is at 3\. web still answers the OLD code at its public address until it is at 4, so a request you make yourself now \(curl, a browser\) to it reads the old code\. Ask through railway_run \(it waits for the build\) or wait with railway_status, then look\./);
  assert.match(buildingLine(at4, { web: 3, api: 3 }), /^Generation 4 is building; api is at 3, web is at 3\. api, web still answer the OLD code at their public addresses until they are at 4, so a request you make yourself now \(curl, a browser\) to one of them reads the old code\./);
  assert.match(buildingLine(at4, { web: 4, api: 4 }), /^Generation 4 is building; api is at 4, web is at 4: every routed service already answers generation 4, and the generation is live once the rest of it is applied\./);
  assert.equal(buildingLine(at4, {}), line, "no services said: the line as before");
  assert.equal(buildingLine({ ...at4, applied: 4 }, { web: 4 }), "", "live: nothing to say, whatever the services");
  // It is the LAST line, of the text and of the summary, after however long a listing of files; and it is not said twice.
  const long = { content: [{ type: "text" as const, text: ["In sandbox launchpad-ab55 (db374178), branch launchpad-ab55, generation 4 (generation 3 is live; 4 is building).", "Changed 4 files in the sandbox.", ...Array.from({ length: 200 }, (_, index) => `${index + 1}: code`)].join("\n") }], structuredContent: { summary: "x", where: { generation: 4, applied: 3 } } };
  const ended = server.withBuildingLine(long, line);
  assert.equal(ended.content[0]!.text.split("\n").at(-1), line);
  assert.equal(String(ended.structuredContent!.summary).split("\n").at(-1), line);
  assert.equal(server.withBuildingLine(ended, line), ended);
  assert.equal(server.withBuildingLine(long, ""), long);

  // Through the server: an edit, a write and a run that changes files, against a daemon whose builds take a while.
  const { StandInDaemon } = await import("./daemon.ts");
  const daemon = new StandInDaemon({ "apps/api/src/a.ts": "export const a = 1;\n" });
  daemon.buildMs = 400;
  process.env.RAILWAY_MCP_WORKSPACE = "1";
  process.env.RAILWAY_MCP_SKILL = "0";
  server.setWorkspaceChannels(() => daemon);
  const say = async (tool: string, input: Record<string, unknown>) => ((await server.callTool(tool, input)) as { content: Array<{ text: string }>; isError?: boolean });
  const last = (result: { content: Array<{ text: string }> }) => result.content[0]!.text.split("\n").at(-1)!;
  try {
    const edited = await say("railway_edit", { edits: [{ path: "apps/api/src/a.ts", old: "a = 1", new: "a = 2", hash: hashOf(daemon.files.get("apps/api/src/a.ts")!) }] });
    assert.notEqual(edited.isError, true);
    assert.match(last(edited), /^Generation 2 is building: the public addresses still answer generation 1 until it is live, so a request you make yourself now \(curl, a browser\) reads the OLD code\. Ask through railway_run \(it waits for the build\) or wait with railway_status, then look\. Any answer's X-Rlocal-Generation header \(curl -i\) says which generation gave it\.$/);
    const written = await say("railway_write", { files: [{ path: "apps/api/src/new.ts", content: "export const n = 1;\n" }] });
    assert.notEqual(written.isError, true);
    assert.match(last(written), /^Generation 3 is building: the public addresses still answer generation \d until it is live/);
    // An edit and a write stay ONE request each: no /state is asked for them (the per-service line is for up and status, which ask the daemon anyway).
    assert.equal(daemon.requests.filter(request => request.route === "/state").length, 0);
    // A run waits behind the barrier, so its own answer is on the new generation and carries no such line.
    const ran = await say("railway_run", { command: "true" });
    assert.match(ran.content[0]!.text, /on generation 3/);
    assert.doesNotMatch(ran.content[0]!.text, /is building: the public addresses/);
    // Read, which changes nothing, never carries it either.
    assert.doesNotMatch((await say("railway_read", { paths: ["apps/api/src/a.ts"] })).content[0]!.text, /still answer generation/);
  } finally {
    server.setWorkspaceChannels(undefined);
    delete process.env.RAILWAY_MCP_WORKSPACE;
    delete process.env.RAILWAY_MCP_SKILL;
  }
});

test("door A S7 run 1: a save this tool stopped waiting for is said as what is KNOWN (the client's failure line; in progress only when the platform was asked; else not saved and why is not known), with whether it is listed now and what to tell the person", async () => {
  const remote = await import("../../mcp/remote.ts");
  const server = await import("../../mcp/server.ts");
  const failed = "\x1b[2m  syncing every filesystem\x1b[0m\nerror Nothing was saved: files in sandbox e68bdf55-c537-4bf9-bc96-3a37ef259ca0 changed while the platform took the disk (/root/.t3/userdata/logs/server.trace.ndjson was written after the disk was synced for the save), so the copy could hold names without their contents; it was deleted. Save again when nothing is writing there.\n";
  assert.deepEqual(remote.readTimedOut(failed).state, "failed");
  assert.match(remote.readTimedOut(failed).line, /^Nothing was saved: files in sandbox e68bdf55.*Save again when nothing is writing there\.$/);
  assert.deepEqual(remote.readTimedOut("  holding the daemon\n  asking the platform to take the disk (attempt 1 of 3)\n", remote.SAVE_ASKED), { state: "in-progress", line: "asking the platform to take the disk (attempt 1 of 3)" });
  assert.equal(remote.readTimedOut("asking the platform to take the disk\nerror Nothing was saved: the platform refused\n", remote.SAVE_ASKED).state, "failed", "a failure after the request is the outcome");
  assert.deepEqual(remote.readTimedOut("  waiting for the sandbox to stop writing\n", remote.SAVE_ASKED), { state: "unknown", line: "waiting for the sandbox to stop writing" });
  assert.deepEqual(remote.readTimedOut(""), { state: "unknown", line: "" });

  // The case seen: failed, did not exit, timed out. Never "is being saved"; the failure is the answer and the person is told not saved.
  const seen = server.saveOutcome({ name: "s7-door-a", status: 0, timedOut: true, output: failed, listed: false, limitSeconds: 280 });
  assert.deepEqual([seen.saved, seen.state], [false, "failed"]);
  assert.match(seen.words, /^NOT SAVED: Nothing was saved: files in sandbox e68bdf55.*\(The client said so and did not exit; this tool stopped waiting after 280 s and the client had not ended\.\) No save named "s7-door-a" is listed now\./);
  assert.match(seen.words, /The work is only in the running sandbox until a save succeeds.* Tell the person: not saved, and why\.$/);
  assert.doesNotMatch(seen.words, /is being saved|still copying|To come back to this state/);
  // The platform was asked and has not answered: in progress, not saved yet, and the name is not a way back until it is listed.
  const flying = server.saveOutcome({ name: "n", status: 0, timedOut: true, output: "asking the platform to take the disk (attempt 1 of 3)\n", listed: false, limitSeconds: 280 });
  assert.deepEqual([flying.saved, flying.state], [false, "in-progress"]);
  assert.match(flying.words, /^NOT SAVED YET, in progress: the platform was asked to take the disk .*No save named "n" is listed now\..*Tell the person: not saved yet, still in progress; do not give them the name as a way back until it is listed\.$/);
  // The client's own lines (14a5811, 8c7712a): asked is in progress; answered is still not saved, the copy is unchecked and unlisted.
  const asking = "  asking the platform to save the disk of sandbox e68bdf55-c537-4bf9-bc96-3a37ef259ca0 as unchecked.e68bdf55.1765012345\n";
  const answered = `${asking}  the platform has answered: the disk is saved; held as unchecked.e68bdf55.1765012345 until it is checked: it becomes n once nothing is seen to have changed while it was taken\n`;
  assert.equal(remote.readTimedOut(asking, remote.SAVE_ASKED).state, "in-progress");
  assert.deepEqual([remote.platformAnswered(asking), remote.platformAnswered(answered), remote.platformAnswered(`${answered}${asking}`)], [false, true, false], "a retry's asking after an answer is asking again");
  const checking = server.saveOutcome({ name: "n", status: 0, timedOut: true, output: answered, listed: false, limitSeconds: 280 });
  assert.deepEqual([checking.saved, checking.state], [false, "in-progress"]);
  assert.match(checking.words, /^NOT SAVED YET, in progress: the platform has taken the disk, and the client was still CHECKING it .*is deleted if anything changed in the sandbox while it was taken.*No save named "n" is listed now\..*Tell the person: not saved yet, the copy is being checked; do not give them the name as a way back until it is listed\.$/);
  assert.equal(server.saveOutcome({ name: "n", status: 0, timedOut: true, output: `${answered}error Nothing was saved: files in sandbox e68bdf55 changed while the platform took the disk\n`, listed: false, limitSeconds: 280 }).state, "failed", "a refusal after the answer is the outcome");
  // Neither: nothing is claimed.
  const unknown = server.saveOutcome({ name: "n", status: 0, timedOut: true, output: "  waiting for the sandbox to stop writing\n", listed: true, limitSeconds: 280 });
  assert.deepEqual([unknown.saved, unknown.state], [false, "unknown"]);
  assert.match(unknown.words, /^NOT SAVED, and why is not known: .*Its last line was: "waiting for the sandbox to stop writing"\. A save named "n" IS listed now\. A listed copy the client did not finish vouching for is not one to start from\..*Tell the person: not saved; the reason is not known; railway_save again\.$/);
  // Ended well: saved, and whether it is listed; ended badly: not saved, with the client's line.
  assert.match(server.saveOutcome({ name: "n", status: 0, timedOut: false, output: "template n saved from sandbox x in 41 s: …", listed: true, limitSeconds: 280 }).words, /^A save named "n" IS listed now\. Tell the person: saved and listed as "n"\.$/);
  assert.match(server.saveOutcome({ name: "n", status: 0, timedOut: false, output: "", listed: undefined, limitSeconds: 280 }).words, /could not be read .* Tell the person: saved as "n"\.$/);
  const bad = server.saveOutcome({ name: "n", status: 1, timedOut: false, output: failed, listed: false, limitSeconds: 280 });
  assert.deepEqual([bad.saved, bad.state], [false, "failed"]);
  assert.match(bad.words, /^NOT SAVED: Nothing was saved: .* Tell the person: not saved, and why\.$/);

  // The same reading for a destroy: a failure line; else gone only if the platform no longer lists it.
  assert.match(server.destroyOutcome({ what: "Sandbox abc", output: "error the platform refused the delete\n", stillListed: true, limitSeconds: 100 }).words, /^NOT DELETED: the platform refused the delete/);
  assert.deepEqual(server.destroyOutcome({ what: "Sandbox abc", output: "exporting…\n", stillListed: false, limitSeconds: 100 }).state, "deleted");
  const there = server.destroyOutcome({ what: "Sandbox abc", output: "exporting the branch\n", stillListed: true, limitSeconds: 100 });
  assert.equal(there.state, "in-flight");
  assert.match(there.words, /^Sandbox abc is NOT KNOWN TO BE DELETED: .*the platform still lists it\. Its last line was: "exporting the branch"\..*say it is deleted only when it is not listed\.$/);
  assert.equal(server.destroyOutcome({ what: "Fork a", output: "", stillListed: undefined, limitSeconds: 100 }).state, "unknown");
});

test("live run 4: the environment's listing is one asking shared by a status's local look and its answer (started beside a slow look, not after it), and asked afresh once that answer is old", async () => {
  const server = await import("../../mcp/server.ts");
  const held = new Map<string, { at: number; answer: Promise<string> }>();
  let asked = 0;
  const ask = async () => `listing ${(asked += 1)}`;
  const first = server.sharedAsking("dir|", ask, 10_000, held);
  const second = server.sharedAsking("dir|", ask, 10_000, held);
  assert.equal(first, second, "the same asking, not a second one");
  assert.equal(await second, "listing 1");
  assert.equal(await server.sharedAsking("other|", ask, 10_000, held), "listing 2", "another directory asks for itself");
  held.get("dir|")!.at -= 11_000;
  assert.equal(await server.sharedAsking("dir|", ask, 10_000, held), "listing 3", "an old answer is not given again");
  // An asking that fails is the caller's to hear, and does not crash the process when nobody waits for it.
  const failing = server.sharedAsking("bad|", async () => { throw new Error("no platform"); }, 10_000, held);
  await assert.rejects(failing, /no platform/);
});

// ---- whose a save is (door B resume story, run 3: day 2 started from another checkout's save) -----------------------

test("saves say whose they are: this checkout's own by its own record, first; another checkout's said as that, with the platform's source sandbox when it gives one; the way back names this checkout's newest own save, never the environment's newest", async () => {
  const remote = await import("../../mcp/remote.ts");
  const server = await import("../../mcp/server.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const mine = { name: "resume-day1", savedAt: "2026-12-06T09:00:00.000Z", from: "sbx-1111aaaa", fromName: "outside-story", environment: "env", slug: "launchpad", upArgs: ["api"] };
  const note = { savedAt: "2026-12-06T09:01:00.000Z", branch: "feature/pins", commit: "a".repeat(40) };
  const own = remote.ownedView({ name: "resume-day1", createdAt: "2026-12-06T09:02:10.000Z", volumeMountPaths: [] }, mine, note);
  assert.equal(own.whose, "this");
  // The inside door's story saved a near-identical name minutes later in the same environment: no record of it here.
  const theirs = remote.ownedView({ name: "resume-day1b", createdAt: "2026-12-06T09:10:00.000Z", volumeMountPaths: ["/data/db"] }, undefined, undefined);
  assert.equal(theirs.whose, "other");
  const withSource = remote.ownedView({ name: "inside-save", createdAt: "2026-12-06T09:20:00.000Z", volumeMountPaths: [], sourceSandboxName: "inside-story", sourceSandboxId: "sbx-2222bbbb" }, undefined, undefined);
  // Newest first would put theirs on top: this checkout's own comes first whatever its age.
  const list = remote.ownFirst([withSource, theirs, own]);
  assert.deepEqual(list.map(entry => entry.name), ["resume-day1", "inside-save", "resume-day1b"]);
  assert.deepEqual(remote.templateLines(list), [
    `  "resume-day1": saved from THIS checkout's sandbox outside-story at 2026-12-06 09:02 UTC, when this checkout was on feature/pins at aaaaaaaa (slice api, no data volumes)`.replace("(slice api, no data volumes)", `(${own.what})`),
    `  "inside-save": saved from another checkout or machine (sandbox inside-story) at 2026-12-06 09:20 UTC (no data volumes)`,
    `  "resume-day1b": saved from another checkout or machine at 2026-12-06 09:10 UTC (with its own copy of the data at /data/db)`,
  ]);
  const said = remote.describeSaves([withSource, theirs, own]);
  assert.match(said, /^Saved by THIS checkout \(railway_save; newest first\):\n  "resume-day1": saved from THIS checkout's sandbox outside-story/);
  assert.match(said, /\nOther saves in this environment, NOT this checkout's \(another checkout's or machine's code and data\):\n  "inside-save"/);
  assert.match(said, /\nTo come back to this checkout's work: railway_up target="sandbox" template="resume-day1" \(its newest own save\)/);
  assert.match(said, /Start from one of the others only when the person names it: it holds someone else's work\.$/);
  assert.doesNotMatch(said, /template="inside-save"|template="<name>"/, "the hint never names the environment's newest");
  // None of its own: said plainly BEFORE the others are listed, and no save is offered as the person's work.
  const none = remote.describeSaves([withSource, theirs]);
  assert.match(none, /^THIS checkout has saved nothing itself: no save listed below is known to be this checkout's work\.\nSaves in this environment, NOT this checkout's /);
  assert.match(none, /If the person asks to pick up their earlier work, none of these is it as far as this checkout knows: say so, and start from one only when the person names it/);
  assert.equal(remote.describeSaves([]), "");
  // The same name saved again by someone else: the platform's source differs, or the listed save is much later than this checkout's record.
  const overSource = remote.ownedView({ name: "resume-day1", createdAt: "2026-12-06T09:02:10.000Z", volumeMountPaths: [], sourceSandboxId: "sbx-9999", sourceSandboxName: "someone" }, mine, note);
  assert.equal(overSource.whose, "other");
  assert.match(remote.templateLines([overSource])[0]!, /saved from another checkout or machine \(sandbox someone\) at .* \(this checkout saved that name at 2026-12-06 09:00 UTC, and the save listed now is from another sandbox: not this checkout's\)$/);
  assert.equal(remote.ownedView({ name: "resume-day1", createdAt: "2026-12-06T11:00:00.000Z", volumeMountPaths: [] }, mine, note).whose, "other");
  assert.equal(remote.ownedView({ name: "resume-day1", createdAt: "2026-12-06T09:02:10.000Z", volumeMountPaths: [], sourceSandboxId: "sbx-1111aaaa" }, mine, note).whose, "this", "the platform's source agrees with the record");
  // An automatic template is nobody's work: never this checkout's own, never the way back.
  const auto = remote.ownedView({ name: "auto.launchpad.abc", createdAt: "2026-12-06T09:30:00.000Z", volumeMountPaths: [] }, { ...mine, name: "auto.launchpad.abc", automatic: true }, undefined);
  assert.equal(auto.whose, "other");
  assert.equal(remote.describeSaves([auto]), "");
  assert.match(remote.describeSaves([auto, own]), /Automatic templates of built images \(nobody's work.*: "auto\.launchpad\.abc"\.\nTo come back to this checkout's work: railway_up target="sandbox" template="resume-day1"/);
  // railway_up: a start from nothing names this checkout's own as the way back; a start from another's save says whose it is.
  assert.match(server.passedBySaves([withSource, own], { path: "cold" }), /^ Note: this start builds from nothing, on the environment's data as it is now; it does not use this checkout's own save "resume-day1", nor the save of another checkout or machine "inside-save"\. If the person is coming back to their saved work, that is template="resume-day1" \(this checkout's newest own save\)\.$/);
  assert.match(server.passedBySaves([withSource], { path: "cold" }), /This checkout has saved nothing itself: none of those is known to be the person's earlier work\.$/);
  assert.equal(server.passedBySaves([auto]), "");
  // Fourth round: fifty teardown.* names were listed in one note. Captures are counted, the three latest named, and never offered as the person's save.
  const fifty = Array.from({ length: 50 }, (_, index) => remote.ownedView({ name: `teardown.sbx-${String(index).padStart(2, "0")}`, createdAt: `2026-12-06T09:${String(index).padStart(2, "0")}:00.000Z`, volumeMountPaths: [] }, undefined, undefined));
  const capped = server.passedBySaves([...fifty, withSource, own], { path: "cold" });
  assert.match(capped, /it does not use this checkout's own save "resume-day1", nor the save of another checkout or machine "inside-save", nor the 50 disks the platform captured when sandboxes were removed \(the latest three: "teardown\.sbx-49", "teardown\.sbx-48", "teardown\.sbx-47"\)\. If the person is coming back to their saved work, that is template="resume-day1"/);
  assert.equal((capped.match(/teardown\./g) ?? []).length, 3);
  assert.match(server.passedBySaves(fifty.slice(0, 1), { path: "cold" }), /it does not use the 1 disk the platform captured when sandboxes were removed \("teardown\.sbx-00"\)\.$/);
  // What the note says is the start's own decision. From an automatic template it says so, and never "builds from nothing".
  const autoListed = remote.ownedView({ name: "auto-launchpad-dabd9526-173cc421", createdAt: "2026-12-06T09:30:00.000Z", volumeMountPaths: [] }, undefined, undefined);
  const fromAuto = server.passedBySaves([withSource, autoListed], { path: "automatic-template", template: "auto-launchpad-dabd9526-173cc421", data: "environment" });
  assert.match(fromAuto, /^ Note: this start uses the automatic template "auto-launchpad-dabd9526-173cc421" \(a disk saved by an earlier bring-up with the same dependency files and recipes: the image of each service is reused where its build context is what that image was built from, and rebuilt there where it differs\)\. The code is this checkout's, put in fresh; the data is a fresh fork of the environment's volumes as they are now, nothing of the template's\. Nobody's work is in that template\. It does not use the save of another checkout or machine "inside-save"\./);
  assert.doesNotMatch(fromAuto, /builds from nothing/);
  assert.doesNotMatch(fromAuto, /does not use[^.]*auto-launchpad/, "an automatic template is never listed among the saves passed by");
  assert.match(server.passedBySaves([], { path: "automatic-template", template: "auto-launchpad-dabd9526-0000aaaa", data: "none", nearest: true }), /^ Note: this start uses the automatic template "auto-launchpad-dabd9526-0000aaaa" \(the latest saved disk of this slice, built from other dependency files or recipes: the image of each service is reused where its build context is what that image was built from, and rebuilt there where it differs\)\. The code is this checkout's, put in fresh; no volume is forked\. Nobody's work is in that template\.$/);
  // Another checkout's automatic template, of which this checkout holds no record, is not "a save of another checkout" either.
  assert.equal(server.passedBySaves([autoListed], { path: "cold" }), "");
  // The decision is not known (the list was not read in time): neither is claimed.
  const unknown = server.passedBySaves([withSource, own]);
  assert.match(unknown, /^ Note: this start is on the environment's data as it is now; it does not use this checkout's own save "resume-day1", nor the save of another checkout or machine "inside-save"\. Whether it builds from nothing or starts from an automatic template of images built earlier was not read in time: railway_status says how it began\. If the person is coming back/);
  assert.doesNotMatch(unknown, /builds from nothing,/);
  // The decision itself is the start's: the same rule (chooseStart) over the same name (autoTemplateName), from the arguments this server sends.
  const remoteSource = readFileSync(new URL("../../mcp/remote.ts", import.meta.url), "utf8");
  assert.match(remoteSource, /return chooseStart\(\{ automatic, listed: templateCache\.facts, wantsVolumes: Object\.values\(volumes\)\.some\(how => how === "fork"\), templateData: false, nearest: nearestWanted\(\) \}\);/);
  assert.match(remoteSource, /return autoTemplateName\(\{ evaluated: site\.evaluated, plan: \{ slug: site\.slug \} \} as Parameters<typeof autoTemplateName>\[0\], toUpArgs\(\{ \.\.\.options, instance: undefined \} as Options\)\.slice\(1\), wanted\);/);
  assert.match(readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8"), /const passedBy = passedBySaves\(unused, began\);/);
  assert.match(server.borrowedSave("inside-save", [withSource, own]), /"inside-save" was NOT saved by this checkout \(it is another checkout's or machine's, from sandbox inside-story\): the sandbox will hold that save's code and data, not this checkout's earlier work\. This checkout's own newest save is "resume-day1"\. Tell the person which one was started\.$/);
  assert.match(server.borrowedSave("inside-save", [withSource]), /This checkout has no save of its own\./);
  assert.equal(server.borrowedSave("resume-day1", [withSource, own]), "");
  assert.equal(server.borrowedSave(undefined, [withSource]), "");
  // The note kept at save time: where this checkout was; read back, and a second save keeps the first.
  const stateDir = mkdtempSync(join(tmpdir(), "rlocal-saves-"));
  try {
    assert.deepEqual(remote.saveNotes(stateDir), {});
    remote.noteSave(stateDir, "resume-day1", note);
    remote.noteSave(stateDir, "later", { savedAt: "2026-12-06T12:00:00.000Z" });
    assert.deepEqual(remote.saveNotes(stateDir), { "resume-day1": note, later: { savedAt: "2026-12-06T12:00:00.000Z" } });
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("the fork tree has a row for every fork that was asked for, from the moment the fork job is started: a tree with the base alone is never handed to a frame while forks are being made", async () => {
  // Seen in a real thread (t3-sandbox on fb849eb): the fork tree frame drew the base alone and asked no more. The page
  // follows a tree only while it has a fork row that is not gone or failed (mcp/app/canvas.html, schedulePoll), and the
  // tree had none between the start of the fork job and the job's first progress file.
  const remote = await import("../../mcp/remote.ts");
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  assert.deepEqual(remote.askedNotSeen({ job: { running: true, labels: ["approach-a", "approach-b"] }, seen: [] }), ["approach-a", "approach-b"]);
  assert.deepEqual(remote.askedNotSeen({ forking: ["approach-a", "approach-b"], job: { running: true }, seen: ["approach-a"] }), ["approach-b"]);
  assert.deepEqual(remote.askedNotSeen({ forking: ["approach-a"], job: { running: true, labels: ["approach-a", "approach-b"] }, seen: [] }), ["approach-a", "approach-b"]);
  // A job that ended, or none: a name left behind in the record is not a fork being made.
  assert.deepEqual(remote.askedNotSeen({ forking: ["approach-a"], job: { running: false, labels: ["approach-a"] }, seen: [] }), []);
  assert.deepEqual(remote.askedNotSeen({ forking: ["approach-a"], seen: [] }), []);
  // Through forkTree, over a checkout's own records.
  const dir = mkdtempSync(join(tmpdir(), "forktree-"));
  try {
    const stateDir = join(dir, ".rlocal");
    mkdirSync(join(stateDir, "mcp", "forks"), { recursive: true });
    const site = { stateDir, root: dir, slug: "launchpad", remoteProject: "launchpad", evaluated: { root: dir, project: { name: "launchpad" } } } as never;
    const base = { id: "base-0000", environment: "env", domains: {}, volumes: {} } as never;
    const rows = async (saved: unknown = base): Promise<string[]> => (await remote.forkTree(site, { services: [] } as never, saved as never)).forks.map(fork => `${fork.label}:${fork.state}:${fork.detail}`);
    assert.deepEqual(await rows(), [], "no fork job: nothing was asked for");
    // The job is started (its process is alive, it has written nothing yet) with the names railway_fork asked for.
    const job = { id: "j1", pid: process.pid, startedAt: new Date().toISOString(), args: [], log: join(stateDir, "mcp", "j1.log"), exit: join(stateDir, "mcp", "j1.exit"), labels: ["approach-a", "approach-b"] };
    writeFileSync(join(stateDir, "mcp", "sandbox-fork.json"), JSON.stringify(job));
    assert.deepEqual(await rows(), ["approach-a:forking:asked for: the fork job is starting", "approach-b:forking:asked for: the fork job is starting"]);
    // Its first act: each fork's own progress. The row is then the job's, once.
    writeFileSync(join(stateDir, "mcp", "forks", "fork-approach-a.json"), JSON.stringify({ label: "approach-a", pid: process.pid, step: "queued", requestedAt: new Date().toISOString() }));
    assert.deepEqual(await rows({ ...(base as object), forking: ["approach-a", "approach-b"] }), ["approach-a:forking:taking a copy of the disk and volumes", "approach-b:forking:asked for: the fork job is starting"]);
    // Recorded: the fork's own row, and no second one.
    const made = { id: "aaaa-1111", label: "approach-a", parent: "base-0000", domains: {}, createdAt: new Date().toISOString() };
    assert.deepEqual((await rows({ ...(base as object), forks: [made], forking: ["approach-b"] })).map(row => row.split(":").slice(0, 2).join(":")), ["approach-a:starting", "approach-b:forking"]);
    // The job has ended: a name it never made is not shown as being made.
    writeFileSync(job.exit, "1\n");
    assert.deepEqual((await rows({ ...(base as object), forks: [made], forking: ["approach-b"] })).map(row => row.split(":")[0]), ["approach-a"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // The page: the frame railway_fork opened asks again while its tree has no fork row (two minutes), so a tree handed too early mends itself.
  const page = readFileSync(new URL("../../mcp/app/canvas.html", import.meta.url), "utf8");
  assert.match(page, /const forksAsked = S\.family === "forks" && S\.opened === "railway_fork" && S\.data && S\.data\.forkTree && S\.data\.forkTree\.forks\.length === 0 && Date\.now\(\) - \(S\.openedAt \|\| 0\) < 120000;/);
  assert.match(page, /forksMoving \|\| forksThere \|\| forksAsked/);
  // railway_fork hands the job the names it worked out, whether they were given or counted.
  assert.match(readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8"), /remote\.startFork\(site, named\.length \? \{ labels: named, [^;]*, labels\);/);
});

test("a disk captured at a teardown never stands among the saves: the listing names the save the person named as the way back, and the capture after it as what it is", async () => {
  const remote = await import("../../mcp/remote.ts");
  const mine = { name: "unique-handles-fix", savedAt: "2026-12-07T11:27:00.000Z", from: "df9abc85", fromName: "launchpad-df9a", environment: "env", slug: "launchpad", upArgs: ["api"] };
  const own = remote.ownedView({ name: "unique-handles-fix", createdAt: "2026-12-07T11:27:10.000Z", volumeMountPaths: [] }, mine, { savedAt: "2026-12-07T11:27:00.000Z" });
  const listed = { name: "teardown.df9abc85", createdAt: "2026-12-07T11:28:30.000Z", sourceSandboxId: "df9abc85", sourceSandboxName: "launchpad-df9a" };
  const capture = remote.ownedByLineage(remote.ownedView({ ...listed, volumeMountPaths: [] }, undefined, undefined), listed, new Set(["df9abc85"]), []);
  const theirs = Array.from({ length: 5 }, (_, index) => remote.ownedView({ name: `teardown.other-${index}`, createdAt: `2026-12-07T10:0${index}:00.000Z`, volumeMountPaths: [] }, undefined, undefined));
  const said = remote.describeSaves([capture, ...theirs, own]);
  const lines = said.split("\n");
  assert.equal(lines[0], "Saved by THIS checkout (railway_save; newest first):");
  assert.match(lines[1]!, /unique-handles-fix/);
  assert.doesNotMatch(lines[1]!, /teardown/);
  assert.match(said, /\nDisks the platform captured when THIS checkout's sandboxes were removed \(not saves anyone named: each is the whole disk as it was then, code and uncommitted work; newest first\):\n  "teardown\.df9abc85"  captured 2026-12-07 11:28 UTC of sandbox launchpad-df9a: railway_up target="sandbox" resume="launchpad-df9a" carries on from it\n5 more such disks of other checkouts' sandboxes are held in this environment: not this checkout's work\./);
  assert.match(said, /To come back to this checkout's work: railway_up target="sandbox" template="unique-handles-fix" \(its newest own save\)/);
  assert.doesNotMatch(said, /template="teardown/);
  assert.equal((said.match(/teardown\.other/g) ?? []).length, 0, "other checkouts' captures are counted, never listed");
  // And the headline over it (ownSaveLead) leads with the named save too.
  assert.match(remote.ownSaveLead([capture, ...theirs, own]), /^YOUR WORK WAS SAVED as "unique-handles-fix"/);
});

test("a gone sandbox with a save of this checkout's own: status leads with it; a status by name of a sandbox this checkout did not make says so first, and its home state is reported as that sandbox's, not as something to act on", async () => {
  const remote = await import("../../mcp/remote.ts");
  const { describeHome } = await import("../../mcp/open.ts");
  const mine = { name: "resume-day1", savedAt: "2026-12-06T09:00:00.000Z", from: "sbx-1111aaaa", fromName: "outside-story", environment: "env", slug: "launchpad", upArgs: ["api"] };
  const own = remote.ownedView({ name: "resume-day1", createdAt: "2026-12-06T09:02:10.000Z", volumeMountPaths: [] }, mine, { savedAt: "2026-12-06T09:01:00.000Z", branch: "feature/pins", commit: "a".repeat(40) });
  // The run's trap: another checkout's save with a later time in its name, holding the db data.
  const theirs = remote.ownedView({ name: "resume-day1-a", createdAt: "2026-12-06T09:10:00.000Z", volumeMountPaths: ["/data/db"] }, undefined, undefined);
  assert.equal(remote.ownSaveLead([theirs, own]), `YOUR WORK WAS SAVED as "resume-day1" at 2026-12-06 09:02 UTC from this checkout's sandbox outside-story (this checkout was on feature/pins at aaaaaaaa): come back to it with railway_up target="sandbox" template="resume-day1". It is this checkout's newest own save; other saves listed below are other checkouts' work, whatever their names or times.`);
  assert.equal(remote.ownSaveLead([theirs]), "", "nothing leads when this checkout saved nothing");
  // Fourth round (a real thread): the sandbox was destroyed a minute after the person's save, and the platform's capture
  // of its disk, being newer, led. The save the person named leads; the capture is said after it, as what it is, and
  // which of the two is later (whether they hold the same work is not known from the listing).
  const capture = remote.ownedByLineage(remote.ownedView({ name: "teardown.sbx-1111aaaa", createdAt: "2026-12-06T09:03:40.000Z", volumeMountPaths: [] }, undefined, undefined), { name: "teardown.sbx-1111aaaa", createdAt: "2026-12-06T09:03:40.000Z", sourceSandboxId: "sbx-1111aaaa", sourceSandboxName: "outside-story" }, new Set(["sbx-1111aaaa"]), []);
  assert.equal(capture.whose, "this");
  const both = remote.ownSaveLead([capture, theirs, own]);
  assert.match(both, /^YOUR WORK WAS SAVED as "resume-day1" at 2026-12-06 09:02 UTC from this checkout's sandbox outside-story/);
  assert.match(both, / The platform also holds "teardown\.sbx-1111aaaa": not a save anyone named, but the whole disk of that sandbox as it was when the sandbox was removed, captured at 2026-12-06 09:03 UTC, AFTER the save: it also holds whatever changed there after the save, if anything did \(not known from here\)\. railway_up target="sandbox" resume="outside-story" carries on from it\.$/);
  const earlier = remote.ownSaveLead([{ ...capture, savedAt: "2026-12-06T08:00:00.000Z" }, own]);
  assert.match(earlier, /^YOUR WORK WAS SAVED as "resume-day1"[\s\S]*captured at 2026-12-06 08:00 UTC, BEFORE the save: the save is the later of the two\.$/);
  // Only a capture: it leads as what it is, never as a save, and the way back is resume.
  assert.equal(remote.ownSaveLead([capture, theirs]), 'YOUR WORK IS HELD by the platform as "teardown.sbx-1111aaaa": not a save anyone named, but the whole disk of this checkout\'s sandbox outside-story as it was when the sandbox was removed, captured at 2026-12-06 09:03 UTC (code and uncommitted work). Carry on from it with railway_up target="sandbox" resume="outside-story".');
  // Ours: made here, a fork of one made here, or home. Anything else is not.
  const ours = new Set(["sbx-1111aaaa"]);
  assert.equal(remote.isOurs({ id: "sbx-1111aaaa" }, ours, false), true);
  assert.equal(remote.isOurs({ id: "sbx-fork", sourceSandboxId: "sbx-1111aaaa" }, ours, false), true);
  assert.equal(remote.isOurs({ id: "sbx-else" }, ours, true), true);
  assert.equal(remote.isOurs({ id: "sbx-else", sourceSandboxId: "sbx-other" }, ours, false), false);
  assert.match(remote.notOursLead("launchpad-41c9"), /^launchpad-41c9 was made from another checkout or machine, not by this one: .* nothing below is yours to act on unless the person asks\.$/);
  const home = { orphanedTurns: ["t3's state shows a turn in flight on thread \"Pins\" and no server process is running"], homeFit: "this small sandbox has 2,259 MB and an agent lives in it" };
  const said = describeHome(home, "status", "launchpad-41c9");
  assert.doesNotMatch(said, /NOTHING IS CARRYING OUT A TURN|What to do|TOO SMALL|Tell the person/, "another's home state is never said as this agent's alarm or instruction");
  assert.match(said, /^In launchpad-41c9 \(not this checkout's sandbox\), its own daemon reports of a thread that is not yours: t3's state shows a turn in flight/);
  assert.match(said, /\nThat is for whoever works in launchpad-41c9: do not open it, wake it or act on it unless the person asks you to\./);
  assert.match(said, /a fact about that sandbox, not about yours\.$/);
  assert.match(describeHome(home, "status"), /^NOTHING IS CARRYING OUT A TURN/, "its own sandbox still leads with it");
});

test("the building line's question never holds a written answer: a status with nothing running asks no daemon, and a daemon that does not answer costs at most its bound (live runs 4 and 5: 15 s after the answer was written)", async () => {
  const server = await import("../../mcp/server.ts");
  let asked = 0;
  // A daemon that never answers, whatever bound it is given.
  server.setWorkspaceChannels(() => ({ request: () => (asked++, new Promise(() => {})) }) as never);
  try {
    const nothing = { content: [{ type: "text" as const, text: "Nothing of this directory runs on this machine." }] };
    let began = Date.now();
    assert.equal(await server.sayBuilding("railway_status", { wait_seconds: 0 }, nothing), nothing);
    assert.equal(await server.sayBuilding("railway_status", {}, { ...nothing, structuredContent: { summary: "x", phase: "stopped" } } as never).then(out => out.content[0]!.text), nothing.content[0].text);
    assert.equal(asked, 0, "no daemon is asked where nothing runs");
    assert.ok(Date.now() - began < 200, "and nothing is waited for");
    began = Date.now();
    const running = { content: [{ type: "text" as const, text: "launchpad: READY" }], structuredContent: { summary: "launchpad: READY", phase: "ready" } };
    const out = await server.sayBuilding("railway_status", { wait_seconds: 0 }, running as never);
    assert.equal(out.content[0]!.text, "launchpad: READY", "an unanswered question adds nothing");
    assert.equal(asked, 1);
    const took = Date.now() - began;
    assert.ok(took >= server.BUILD_ASK_MS && took < server.BUILD_ASK_MS + 1500, `bounded: ${took} ms`);
  } finally {
    server.setWorkspaceChannels(undefined);
  }
  // The local channel's wait for a daemon's record is never longer than its caller's bound.
  assert.match(readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8"), /until = Date\.now\(\) \+ Math\.min\(15_000, asked\?\.timeoutMs \?\? 15_000\)/);
});

test("a save taken of this checkout's sandbox by another caller (the agent inside it) is this checkout's: by the platform's source sandbox when it gives one, else by the sandbox's own record of its last save; never by name or time alone", async () => {
  const remote = await import("../../mcp/remote.ts");
  const ours = new Set(["sbx-base", "sbx-fork"]);
  const listed = { name: "from-inside", createdAt: "2026-12-06T09:30:20.000Z", volumeMountPaths: ["/data/db"] };
  const other = remote.ownedView(listed, undefined, undefined);
  assert.equal(other.whose, "other");
  // The platform's source is this checkout's sandbox, or a fork of it: its own, whoever called save.
  for (const source of ["sbx-base", "sbx-fork"]) {
    const facts = { ...listed, sourceSandboxId: source, sourceSandboxName: "launchpad-a97d" };
    const view = remote.ownedByLineage(remote.ownedView(facts, undefined, undefined), facts, ours, []);
    assert.equal(view.whose, "this");
    assert.match(remote.templateLines([view])[0]!, /^  "from-inside": saved from THIS checkout's sandbox launchpad-a97d at 2026-12-06 09:30 UTC \(taken of this checkout's sandbox by another caller \(the agent inside it, or another client\), as the platform's record of its source says; with its own copy of the data at \/data\/db\)$/);
  }
  // The platform names another sandbox: not ours, whatever the sandbox's file says.
  const foreign = { ...listed, sourceSandboxId: "sbx-else", sourceSandboxName: "launchpad-41c9" };
  assert.equal(remote.ownedByLineage(remote.ownedView(foreign, undefined, undefined), foreign, ours, [{ name: "from-inside", from: "sbx-base", savedAt: listed.createdAt }]).whose, "other");
  // The field not filled yet: the sandbox's own record of its last save decides (same name, one of ours, the same take).
  const left = { name: "from-inside", from: "sbx-base", fromName: "launchpad-a97d", savedAt: "2026-12-06T09:29:40.000Z" };
  const byRecord = remote.ownedByLineage(other, listed, ours, [left]);
  assert.equal(byRecord.whose, "this");
  assert.equal(byRecord.fromName, "launchpad-a97d");
  assert.match(byRecord.what, /as the sandbox's own record of its last save says/);
  assert.equal(remote.ownedByLineage(other, listed, ours, [{ ...left, name: "from-inside-a" }]).whose, "other", "a near-identical name is not it");
  assert.equal(remote.ownedByLineage(other, listed, ours, [{ ...left, from: "sbx-else" }]).whose, "other", "a record carried in from another sandbox's disk is not it");
  assert.equal(remote.ownedByLineage(other, listed, ours, [{ ...left, savedAt: "2026-12-06T07:00:00.000Z" }]).whose, "other", "an earlier take under the same name is not the listed one");
  assert.equal(remote.ownedByLineage(other, listed, ours, []).whose, "other", "nothing known: said as another's");
  // Its own by its own record stays as it was; an automatic template is never anyone's.
  const mine = { name: "from-inside", savedAt: "2026-12-06T09:30:00.000Z", from: "sbx-base", environment: "env", slug: "launchpad", upArgs: [] };
  const own = remote.ownedView(listed, mine, undefined);
  assert.equal(remote.ownedByLineage(own, listed, ours, []), own);
  const auto = remote.ownedView(listed, { ...mine, automatic: true }, undefined);
  assert.equal(remote.ownedByLineage(auto, { ...listed, sourceSandboxId: "sbx-base" }, ours, []).whose, "other");
  // This checkout saved the name once, and the listed take is a later one of its own fork by the agent inside: still its own, with no "replaced".
  const later = { ...listed, createdAt: "2026-12-06T11:00:00.000Z", sourceSandboxId: "sbx-fork" };
  const again = remote.ownedByLineage(remote.ownedView(later, mine, undefined), later, ours, []);
  assert.equal(again.whose, "this");
  assert.equal(again.replaced, undefined);
  assert.deepEqual(remote.insideSaveOf('noise\n{"name":"n","from":"sbx-base","savedAt":"2026-12-06T09:00:00.000Z","slug":"launchpad","upArgs":[],"sync":{}}'), { name: "n", from: "sbx-base", savedAt: "2026-12-06T09:00:00.000Z" });
  assert.equal(remote.insideSaveOf(""), undefined);
  assert.equal(remote.insideSaveOf('{"name":1}'), undefined);
});

test("a copy whose data the daemon could not tell (decision ready-data-unknown) is said as unknown, not fresh: once-claims stand, and what that means for a migration; the other three values say nothing", async () => {
  const { dataOf, describeData, describeHome, homeStateOf } = await import("../../mcp/open.ts");
  // The daemon's field, in either form, or its step's own sentence while it prepares.
  assert.deepEqual(dataOf({ data: { is: "unknown", by: "disk", why: "the disk names no record of this sandbox's start" } }), { is: "unknown", why: "the disk names no record of this sandbox's start" });
  assert.deepEqual(dataOf({ data: "unknown" }), { is: "unknown" });
  assert.deepEqual(dataOf({ step: { n: 7, what: "write the manifest with this sandbox's id; the data is unknown: once-claims stand (read from the disk: db's store has no mark)" } }), { is: "unknown", why: "db's store has no mark" });
  assert.deepEqual(dataOf({ step: { n: 7, what: "write the manifest with this sandbox's id; the data is fresh: once-claims are cleared (said by the caller)" } }), { is: "fresh" });
  assert.deepEqual(dataOf({ step: { n: 7, what: "write the manifest with this sandbox's id; the data is a copy of the source's: once-claims stand (said by the caller)" } }), { is: "copy" });
  assert.equal(dataOf({ data: "banana" }), undefined);
  assert.equal(dataOf({ where: {} }), undefined);
  const said = describeData({ is: "unknown", why: "db's store has no mark" });
  assert.match(said, /^THIS COPY'S DATA IS UNKNOWN: the sandbox could not tell whether its data is the same data its source had or new data \(db's store has no mark\)\. It is not treated as fresh: a command that ran once on the source \(railway_run once="<name>"\) keeps its claim and will NOT run again here\./);
  assert.match(said, /run one again only with rerun="<name>" and only when the person says so\.$/);
  for (const is of ["same", "copy", "fresh"]) assert.equal(describeData({ is }), "", is);
  assert.equal(describeData(undefined), "");
  // In a status and an open, with the other home lines; of a sandbox that is not this checkout's, as that sandbox's.
  assert.match(describeHome(homeStateOf({ where: {}, data: { is: "unknown" } }), "status"), /^THIS COPY'S DATA IS UNKNOWN/);
  assert.equal(describeHome(homeStateOf({ where: {}, data: { is: "fresh" } }), "open"), "");
  assert.equal(describeHome(homeStateOf({ where: {}, data: { is: "unknown" } }), "status", "launchpad-41c9"), "launchpad-41c9's data is unknown to its own daemon (whether it is its source's data or new): commands that ran once there keep their claims.");
});

test("a listing that came back late keeps asking: the status asked again is given the asking still going, not the same late words from the share (live run 6)", async () => {
  const server = await import("../../mcp/server.ts");
  const held = new Map<string, { at: number; answer: Promise<string> }>();
  let asks = 0;
  let land!: (full: string) => void;
  const going = new Promise<string>(resolve => (land = resolve));
  // The first asker's time ran out: it was given the late words, and the asking goes on.
  const first = server.sharedAsking("k", () => (asks++, Promise.resolve("LATE")), 10_000, held);
  assert.equal(await first, "LATE");
  server.keepAsking("k", going, "LATE", 2000, held);
  const second = server.sharedAsking("k", () => (asks++, Promise.resolve("ANEW")), 10_000, held);
  setTimeout(() => land("FULL"), 50);
  assert.equal(await second, "FULL", "the second asker waits for the asking that was still going");
  assert.equal(asks, 1, "and nothing is asked a second time");
  // Late again: the late words again, after the bound and no longer.
  server.keepAsking("k2", new Promise<string>(() => {}), "LATE", 200, held);
  const began = Date.now();
  assert.equal(await server.sharedAsking("k2", () => Promise.resolve("ANEW"), 10_000, held), "LATE");
  assert.ok(Date.now() - began < 1000);
  // An asking that fails after its time is the late words, never a rejection.
  server.keepAsking("k3", Promise.reject(new Error("gone")), "LATE", 200, held);
  assert.equal(await server.sharedAsking("k3", () => Promise.resolve("ANEW"), 10_000, held), "LATE");
});

test("a listing's per-sandbox times fit inside the listing's own, and a sandbox that does not answer in its time is a row that says so by name: never dropped, never holding the others back", async () => {
  const { survey, describeRows, setLocate } = await import("../../mcp/sandboxes.ts");
  const server = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  const number = (name: string): number => Number(new RegExp(`const ${name} = (\\d[\\d_]*);`).exec(server)![1]!.replace(/_/g, ""));
  assert.ok(number("LISTING_LOCATE_MS") + number("LISTING_EACH_MS") + 600 <= number("LISTING_LIMIT_MS"), "locate + state + the platform's list fit in the listing's bound");
  assert.match(server, /locateMs: LISTING_LOCATE_MS/);
  const live = [
    { id: "aaaaaaaa-0000-4000-8000-000000000001", name: "launchpad-quick", status: "RUNNING" },
    { id: "bbbbbbbb-0000-4000-8000-000000000002", name: "launchpad-mute", status: "RUNNING" },
    { id: "cccccccc-0000-4000-8000-000000000003", name: "launchpad-lost", status: "RUNNING" },
  ] as never[];
  // One sandbox's read of where its workspace is never returns; another's daemon never answers; the third answers at once.
  setLocate((_environment, id) => (id.startsWith("cccc") ? new Promise(() => {}) : Promise.resolve("/work/launchpad")));
  // The survey's own timers do not hold a process open (a server has its transport for that): this test does, while it waits.
  const awake = setTimeout(() => {}, 5000);
  try {
    const began = Date.now();
    const timed: Array<{ id: string; locateMs: number; stateMs?: number }> = [];
    const rows = await survey(live, "env", "/work/launchpad", {
      locateMs: 60,
      timeoutMs: 120,
      timed: row => timed.push(row),
      state: sandbox => ((sandbox as { name: string }).name === "launchpad-quick" ? Promise.resolve({ where: { branch: "launchpad-quick", generation: 3, applied: 3 } }) : new Promise(() => {})),
    });
    assert.ok(Date.now() - began < 600, `the survey ends with its own bound: ${Date.now() - began} ms`);
    assert.deepEqual(rows.map(row => row.name), ["launchpad-quick", "launchpad-mute", "launchpad-lost"], "all three are rows");
    const said = describeRows(rows);
    assert.match(said, /^3 sandboxes are running in this environment:/);
    assert.match(said, /launchpad-quick \(aaaaaaaa\): branch launchpad-quick, generation 3, live/);
    assert.match(said, /launchpad-mute \(bbbbbbbb\): its workspace daemon did not answer \(no answer within 0 s\)/);
    assert.match(said, /launchpad-lost \(cccccccc\): its workspace daemon did not answer \(no answer within 0 s\)/);
    assert.deepEqual(timed.map(row => row.id.slice(0, 4)), ["aaaa"], "only what answered is timed as answered");
  } finally {
    clearTimeout(awake);
    setLocate(undefined);
  }
  // By id: the platform's list is not asked again for each sandbox.
  const source = readFileSync(new URL("../../mcp/sandboxes.ts", import.meta.url), "utf8");
  assert.match(source, /await attachById\(environment, id\)\)\.target\.projectDir/);
  assert.doesNotMatch(source, /attachByName\(/);
});

test("while this server is still obtaining its token, a listing that ran out of time says so, and that asking again in a few seconds lists them", async () => {
  const { lateListing } = await import("../../mcp/server.ts");
  assert.equal(lateListing(undefined, {}, 8000, false, true), "The environment's sandboxes are not listed yet: this server has just started and is still obtaining its token for the platform (more than 8 s so far), so nothing has been asked. That is not a statement that there are none: railway_status again in a few seconds lists them.");
  assert.match(lateListing(undefined, {}, 8000, false, false), /^The environment's sandboxes were not listed: asking took more than 8 s/);
  // With the platform's list in hand the token is not the reason, whatever is passed.
  assert.match(lateListing([{ id: "aaaaaaaa-0000-4000-8000-000000000001", name: "launchpad-quick", status: "RUNNING" }] as never, {}, 8000, false, true), /This is the platform's list only/);
});

test("after a keep, to a caller inside the base \"home\" stays the one sandbox it runs in: the keep's result, the status that follows the keep, a status by name, and an open of the kept fork never call the kept fork home", async () => {
  const { describeKeep, homeLine, namedHomeLine } = await import("../../mcp/workspace.ts");
  const { describeOpen } = await import("../../mcp/open.ts");
  const base = { id: "11111111-0000-4000-8000-000000000001", name: "launchpad-41c9" };
  const kept = { id: "22222222-0000-4000-8000-000000000002", name: "launchpad-41c9-try-2", fork: "try-2" };
  // No sentence may make the kept fork the home, in any of the ways it has been said.
  const callsItHome = new RegExp(`Home is now|home is now|is now the home|(${kept.name}|${kept.fork})[^.\\n]*\\bis (now )?(your|the agent's|the) home\\b|your home workspace`);
  // 1. The keep itself, asked from inside.
  const keep = describeKeep({ fork: kept.fork, preview: "https://api-222.x" }, { name: base.name, preview: "https://api-111.x", idleMinutes: 120 }, [{ label: "try-1" }], true);
  // The idle figure is the one this server asks for at a create, said as that: no derived number the code does not enforce.
  assert.match(keep, /was not destroyed\. Untouched, it removes itself when idle \(this server asks for 120 idle minutes when it creates one\)\./);
  assert.doesNotMatch(keep, /within \d+ minutes|300/);
  assert.match(keep, /try-2 is where the work continues/);
  assert.match(keep, /You are still running in launchpad-41c9/);
  // 2. railway_status with no fork, relayed from inside: at the client a call that names no fork now goes to the kept fork, and the lead says whose home is whose.
  const followed = homeLine({ kind: "sandbox-inside-other", name: base.name, other: `${kept.name} (fork ${kept.fork})`, naming: `fork="${kept.fork}"`, kept: true });
  assert.match(followed, /^Your workspace is still the sandbox you are in \(launchpad-41c9\): edit it with your own file tools and shell\. What follows is ANOTHER sandbox, launchpad-41c9-try-2 \(fork try-2\), the fork that was kept: it is where the work continues, and this status describes it because a call that names no fork now goes there: you are outside it/);
  // 3. railway_status by name, from inside: the kept fork, then the base it runs in.
  const namedKept = namedHomeLine({ name: `${kept.name} (22222222)`, id: kept.id, call: `sandbox="${kept.name}"` }, true, base);
  assert.match(namedKept, /^Sandbox launchpad-41c9-try-2 \(22222222\) is the fork that was kept: it is where the work continues, .* It is not where you run \(that is launchpad-41c9\)/);
  const namedBase = namedHomeLine({ name: `${base.name} (11111111)`, id: base.id, call: `sandbox="${base.name}"` }, false, base);
  assert.equal(namedBase, "Sandbox launchpad-41c9 (11111111) is the sandbox you are running in: your home. Edit it with your own file tools and shell.");
  assert.match(namedHomeLine({ name: "launchpad-else (33333333)", id: "33333333", call: 'sandbox="launchpad-else"' }, false, base), /is not the sandbox you run in \(that is launchpad-41c9\): you are outside it/);
  // 4. railway_open of the kept fork, asked from inside: it is prepared as a sandbox to open, and is not called the caller's home.
  const prepared = { guard: "present", agents: ["claude"], login: true, deps: "present", serverLoads: true, registered: "claude", note: true, warm: true, repo: true, hostState: ["t3"] } as never;
  const opened = describeOpen({ sandboxId: kept.id, environmentId: "e", name: kept.name, projectDir: "/work/launchpad", fork: kept.fork } as never, prepared, { ms: 1200 });
  for (const [what, said] of Object.entries({ keep, followed, namedKept, namedBase, opened })) assert.doesNotMatch(said, callsItHome, what);
  // The person's machine (no caller inside) is told as before: there the kept fork IS home.
  assert.match(describeKeep({ fork: kept.fork }, { name: base.name, idleMinutes: 120 }, [], false), /^Kept try-2\. Home is now try-2/);
  assert.equal(namedHomeLine({ name: "launchpad-41c9-try-2 (22222222)", id: kept.id, call: "x" }, true), "Sandbox launchpad-41c9-try-2 (22222222) is your home workspace: calls that name no sandbox act there.");
  assert.match(namedHomeLine({ name: "launchpad-41c9 (11111111)", id: base.id, call: 'sandbox="launchpad-41c9"' }, false), /^Sandbox launchpad-41c9 \(11111111\) is not your home: you are outside it\./);
  // The server passes the caller and the keep to those lines, and gives the structured home flag by where the caller runs.
  const server = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(server, /namedHomeLine\(\{ name: nameOf\(facts\), id: facts\.id, call \}, reached\.home, caller \?/);
  assert.match(server, /readTarget\(site\.stateDir, site\.instance\)\?\.home === fork \? \{ kept: true \}/);
  assert.match(server, /home: caller \? caller === facts\.id : reached\.home/);
});

// ---- door A, S4: a check from inside the home is on the daemon's record, and ship goes by that record ------------------

test("from inside the home: railway_check (naming its own sandbox, target sandbox) is run and recorded by the home's daemon, and railway_ship from either door finds that record; before it there is none, and ship says so", async () => {
  const { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { StandInDaemon } = await import("./daemon.ts");
  const { atHome } = await import("../../mcp/inside.ts");
  const HOME = "40c6e2e8-8652-4b6a-9f98-268a226afd67";
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-s4a-")));
  mkdirSync(join(root, ".railway"), { recursive: true });
  writeFileSync(join(root, ".railway/railway.ts"), "export default {};\n");
  // The home's daemon: it records what a check it ran itself passed on (src/workspace-server.ts recordVerified), and /git returns it.
  const daemon = new StandInDaemon({ "a.ts": "x\n" });
  const head = "d".repeat(40);
  const tree = "e".repeat(40);
  let verified: Record<string, unknown> | undefined;
  const routes: string[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  const channel = {
    sandboxId: HOME,
    request: async (route: string, body: Record<string, unknown>, options?: { timeoutMs?: number }) => {
      routes.push(route);
      if (route === "/run") bodies.push(body);
      if (route === "/git") return { where: (await daemon.request("/state", {} as never)).where, branch: "launchpad-40c6", head, tree, base: "b".repeat(40), commits: [], uncommitted: [], stat: "", ...(verified ? { verified } : {}) };
      const reply = (await daemon.request(route, body as never, options)) as { where: { applied: number }; check?: Record<string, unknown> };
      // As the daemon does (2f2f619): a check at a generation it has already verified, with no command and no `again`, is answered from its record.
      if (route === "/run" && body.check && !body.again && !body.command && verified && verified.generation === reply.where.applied) return { ...reply, check: { ...reply.check, fromRecord: true, verifiedAt: "2026-12-06T10:11:12.000Z" } };
      if (route === "/run" && body.check) verified = { generation: reply.where.applied, head, tree, clean: true, uncommitted: [], at: new Date().toISOString() };
      return reply;
    },
  };
  const env = { target: process.env.RLOCAL_SANDBOX_TARGET, inside: process.env.RAILWAY_MCP_INSIDE, workspace: process.env.RAILWAY_MCP_WORKSPACE };
  delete process.env.RLOCAL_SANDBOX_TARGET;
  process.env.RAILWAY_MCP_WORKSPACE = "1";
  const server = await import("../../mcp/server.ts");
  server.setWorkspaceChannels(() => channel as never);
  try {
    // Before any check: the laptop's client (ship is relayed to it) asks the home's daemon, finds nothing, and refuses in these words.
    assert.match(server.notShippable(verifiedForShip(await changesOf(channel as never), HOME, undefined), { head, uncommitted: [] }, "sandbox 40c6e2e8"), /^No passing railway_check is on record for sandbox 40c6e2e8/);
    // INSIDE the home: the very call of the run, naming the sandbox it runs in and target sandbox.
    process.env.RAILWAY_MCP_INSIDE = HOME;
    assert.deepEqual(atHome({ sandbox: HOME, target: "sandbox", pages: ["/"] }), { pages: ["/"] }, "its own sandbox named, and target sandbox, are simply here");
    assert.deepEqual(atHome({ target: "local", fresh: true }), { target: "local", fresh: true });
    routes.length = 0;
    const checked = (await server.callTool("railway_check", { cwd: root, sandbox: HOME, target: "sandbox" })) as { content: Array<{ text: string }>; isError?: boolean };
    assert.notEqual(checked.isError, true, checked.content[0]!.text.slice(0, 300));
    assert.doesNotMatch(checked.content[0]!.text, /There is no sandbox for this project/);
    assert.match(checked.content[0]!.text, /^Wiring: all 17 checks passed\.$/m);
    assert.match(checked.content[0]!.text, /This check is on this sandbox's own daemon's record \(generation \d+, the commit and tree the repository is at now\): railway_ship ships exactly that, from here or from the person's machine\./);
    assert.ok(routes.includes("/run"), "the daemon ran the check itself: that is what records it");
    assert.ok(verified, "and it is on the daemon's record");
    // With no sandbox named at all, the same.
    verified = undefined;
    const plain = (await server.callTool("railway_check", { cwd: root })) as { content: Array<{ text: string }>; isError?: boolean };
    assert.match(plain.content[0]!.text, /^Wiring: all 17 checks passed\.$/m);
    assert.ok(verified);
    // SHIP, relayed to the laptop's client (no longer inside): it reads the daemon's record first, with no file of its own, and has what to ship.
    delete process.env.RAILWAY_MCP_INSIDE;
    const now = await changesOf(channel as never);
    const record = verifiedForShip(now, HOME, undefined);
    assert.deepEqual(record && { sandbox: record.sandbox, commit: record.commit, tree: record.tree, generation: record.generation, uncommitted: record.uncommitted }, { sandbox: HOME, commit: head, tree, generation: (verified as { generation: number }).generation, uncommitted: [] });
    assert.equal(server.notShippable(record, { head: now.head, uncommitted: [] }, "sandbox 40c6e2e8"), "", "nothing refuses the ship");
    // A LAPTOP check, then a laptop ship: the laptop's check of its own sandbox is run by that sandbox's daemon too
    // (the one call the tool makes for it), and the ship that follows goes by the daemon's record, with no file here.
    verified = undefined;
    routes.length = 0;
    const laptop = await server.daemonCheck(channel as never);
    assert.deepEqual([laptop.summary?.passed, laptop.summary?.failed], [17, 0]);
    assert.deepEqual(routes, ["/run"], "one request, to the daemon, with check");
    const afterLaptop = verifiedForShip(await changesOf(channel as never), HOME, undefined);
    assert.equal(afterLaptop?.commit, head);
    assert.equal(server.notShippable(afterLaptop, { head, uncommitted: [] }, "sandbox 40c6e2e8"), "");
    // Nothing but the daemon makes a record: the server has no route by which it tells the daemon "this passed", writes
    // this machine's file only as a copy of the daemon's record, and runs every check against a sandbox through the daemon.
    const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
    assert.doesNotMatch(source, /VERIFIED_ROUTE|"\/verified"|writeVerified\(cwd, verifiedOf\(|newestVerified/);
    // The copy is of the daemon's record and of nothing else: as the check's own reply carried it, or (a daemon from before that) as /git gives it.
    assert.match(source, /const after = checked\?\.git \? changesGiven\(\{ \.\.\.checked\.git, where: checked\.where \}\) : await changesOf\(channel\)\.catch\(\(\) => undefined\);\n    const copy = verifiedForShip\(after, channel\.sandboxId, undefined\);\n    if \(copy\) writeVerified\(cwd, copy\);/);
    assert.match(source, /const own = Boolean\(channel\?\.sandboxId\) && remote_ && !direct;/);
    assert.match(source, /if \(channel && \(direct \|\| own\)\) \{[\s\S]{0,600}checked = await daemonCheck\(channel, input\.fresh === true, \{ look: own \}\);/);
    // Asked again at the same generation and commit, the DAEMON answers from its record and the result says which it
    // was; `again` is sent only when the caller asked for a fresh run; no command ever rides with a check (it would force a run).
    const second = await server.daemonCheck(channel as never);
    assert.equal(second.summary?.fromRecord, true);
    assert.match(second.said, /^NOT RUN AGAIN: the sandbox's daemon answered from its own record, verified at 2026-12-06 10:11:12 UTC at generation \d+\. .* railway_check fresh=true runs every probe again\.$/);
    assert.deepEqual((second.ran.structured.check as { ran: string; verifiedAt: string }).ran, "from-record");
    assert.equal(bodies.at(-1)!.again, undefined);
    const third = await server.daemonCheck(channel as never, true);
    assert.equal(bodies.at(-1)!.again, true);
    assert.equal(third.summary?.fromRecord, undefined);
    assert.match(third.said, /^Every probe was RUN NOW by the sandbox's own daemon at generation \d+ \(fresh=true asked for it\), which records what passed/);
    assert.equal((third.ran.structured.check as { ran: string }).ran, "now");
    assert.ok(bodies.filter(body => body.check).every(body => body.command === undefined), "a check carries no command");
    // Through the tool, by name from the laptop: left out, the record answers; fresh=true runs.
    const byName = (await server.callTool("railway_check", { cwd: root, sandbox: HOME })) as { content: Array<{ text: string }> };
    assert.match(byName.content[0]!.text, /Wiring: all 17 checks passed\.[\s\S]*NOT RUN AGAIN: /);
    assert.equal(bodies.at(-1)!.again, undefined);
    const byNameFresh = (await server.callTool("railway_check", { cwd: root, sandbox: HOME, fresh: true })) as { content: Array<{ text: string }> };
    assert.match(byNameFresh.content[0]!.text, /Every probe was RUN NOW by the sandbox's own daemon/);
    assert.equal(bodies.at(-1)!.again, true);
    assert.equal(source.match(/verifiedForShip\(/g)?.length, 4, "the status's production line, the copy kept after a check, ship, and the hand-over note");
  } finally {
    server.setWorkspaceChannels(undefined);
    for (const [key, name] of [["target", "RLOCAL_SANDBOX_TARGET"], ["inside", "RAILWAY_MCP_INSIDE"], ["workspace", "RAILWAY_MCP_WORKSPACE"]] as const) {
      if (env[key] === undefined) delete process.env[name];
      else process.env[name] = env[key];
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("inside a home the DATA line says a store on a volume the platform mounted is the data the sandbox was started with (a fork), never a mounted directory", async () => {
  const { mountedForks } = await import("../../mcp/workspace.ts");
  const services = [
    { name: "db", volumes: [{ volume: "db-data", hostPath: "/data/db" }] },
    { name: "cache", volumes: [{ volume: "cache-data" }] },
    { name: "files", volumes: [{ volume: "files-data", hostPath: "/work/launchpad/files" }] },
  ];
  assert.deepEqual(mountedForks(services, path => path === "/data/db"), { "db-data": "the db data this sandbox was started with (a volume the platform mounted at /data/db: forked from the environment's, or from the save it was started from)" });
  assert.deepEqual(mountedForks(services, () => false), {});
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  // Only inside a sandbox; a person's machine keeps "existing data in a mounted directory".
  assert.match(source, /const forks = selfOf\(\) \? mountedForks\(loaded\.plan\.services, isMountPoint\) : \{\};/);
  assert.match(source, /`\$\{node\.name\} = fork of \$\{node\.volumes\.find\(volume => volume\.source === "fork"\)!\.forkOf \?\? "a real volume"\} \(its real rows as of the moment the sandbox forks them; the sandbox's own DATA line says that time\)`/);
});

test("the per-probe view of a check is drawn from what the sandbox's daemon returns: its own rows when it sends them (4a68b34), else its failures and its count", async () => {
  const { probesOf } = await import("../../mcp/workspace.ts");
  const rows = [
    { group: "Routes", ok: true, subject: "web", what: "GET /", target: "http://web.localhost/", detail: "200" },
    { group: "References", ok: false, subject: "api", what: "DATABASE_URL", target: "db:5432", detail: "connection refused" },
  ];
  assert.deepEqual(probesOf({ passed: 1, failed: 1, failures: ["References: api DATABASE_URL -> db:5432: connection refused"], results: rows }), rows.map(({ group, subject, what, target, ok, detail }) => ({ group, subject, what, target, ok, detail })));
  // A daemon from before the rows: each failure as it named it, and one row per passing probe that says no detail came.
  const old = probesOf({ passed: 2, failed: 1, failures: ["Routes: web GET / -> http://web.localhost/: answered 500"] });
  assert.deepEqual(old[0], { group: "Routes", subject: "web", what: "GET /", target: "http://web.localhost/", ok: false, detail: "answered 500" });
  assert.equal(old.length, 3);
  assert.deepEqual(old.slice(1).map(row => [row.ok, row.subject]), [[true, "probe 1 of 2"], [true, "probe 2 of 2"]]);
  assert.match(old[1]!.detail, /its count of passing probes, not each one's detail/);
  assert.deepEqual(probesOf({ passed: 0, failed: 1, failures: ["something the daemon said plainly"] }), [{ group: "Check", subject: "", what: "", target: "", ok: false, detail: "something the daemon said plainly" }]);
});

test("railway_sweep, from door B's try-n-ways run (20b4ae9): a measure that cannot run makes no fork; a sweep that ran nothing leaves its forks unused and the next one reuses them, saying so per fork", async () => {
  const { forksToMake, measureTried, ranNothing, sweepForks, sweepForksSaid } = await import("../../mcp/fanout.ts");
  // The run's first call: the measure's SQL was wrong. Tried once in the base first, it is the sweep's whole answer.
  const error = "ERROR:  UNION types text and integer cannot be matched\nLINE 1: ... from posts union all select 'follows', count(*), 0 from fol...\n                                                             ^";
  const tried = measureTried({ exitCode: 1, output: error }, "db");
  assert.equal(tried.state, "failed");
  assert.equal(tried.state === "failed" && tried.said, `NO FORK WAS MADE and no candidate was run. The measure command was tried once first, in the base (it only reads), and it did not run there (exit 1): ERROR: UNION types text and integer cannot be matched LINE 1: ... from posts union all select 'follows', count(*), 0 from fol... ^\nFix the measure (try it with railway_run service="db" until it prints what you want compared), then sweep again. Forks this checkout already has are as they were: unused ones are reused by the next sweep.`);
  assert.deepEqual(measureTried({ exitCode: 0, output: "posts 200000 a5c8\nfollows 150000\n" }, "db"), { state: "ok", base: "posts 200000 a5c8\nfollows 150000" });
  // The base could not be asked at all: unknown, and then ONE fork first.
  assert.deepEqual(measureTried(undefined, "db"), { state: "unknown", why: "the base did not answer" });
  assert.equal(measureTried({ exitCode: undefined, output: "", problem: "timed out after 120 s" }, "db").state, "unknown");
  // What the run's first sweep left: four forks, four rows "Not run" (as it was before this rule). They are unused.
  const names = ["sweep-01-plain-index", "sweep-02-lowercase-all", "sweep-03-delete-newer", "sweep-05-rename-newer-suffix"];
  const forks = ["sweep-1", "sweep-3", "sweep-2", "sweep-4"].map(label => ({ label, id: `id-${label}`, ready: true, generation: 2 }));
  const note = "not run: the measurement did not run in this fork (exit 1): ERROR: UNION types text and integer cannot be matched";
  const rows = names.map((candidate, index) => ({ fork: forks[index]!.label, sandbox: forks[index]!.id, generation: 2, result: { candidate, verdict: "error" as const, label: "Not run", note, at: "2026-12-06T12:00:00.000Z" } }));
  assert.ok(rows.every(row => ranNothing(row as never)));
  const second = sweepForks(forks, rows as never, 2);
  assert.deepEqual(second.free, ["sweep-1", "sweep-3", "sweep-2", "sweep-4"]);
  assert.equal(forksToMake(names.length, second.free.length, 0), 0, "the run's second call makes NO fork (it made four more)");
  assert.equal(sweepForksSaid({ taken: second.free, made: [], baseGeneration: 2 }), "Forks: sweep-1 reused, sweep-3 reused, sweep-2 reused, sweep-4 reused. Reused = a fork this checkout already had in which no candidate has run (a sweep whose candidates did not run leaves its forks unused). No fork was made by this call.");
  // A fork a candidate ran in, or was edited in, is used up; one whose code moved from the base's generation is not reused and is named.
  const ran = [{ ...rows[0]!, result: { ...rows[0]!.result, verdict: "fail" as const, label: "Failed" } }, { ...rows[1]!, edited: ["a.ts"] }, rows[2]!, rows[3]!];
  assert.deepEqual(ran.map(row => ranNothing(row as never)), [false, false, true, true]);
  const mixed = sweepForks([...forks.slice(0, 3), { ...forks[3]!, generation: 4 }, { label: "sweep-9", id: "id-9", ready: false }], ran as never, 2);
  assert.deepEqual(mixed, { free: ["sweep-2"], moved: [{ label: "sweep-4", generation: 4 }] });
  assert.equal(forksToMake(4, mixed.free.length, 0), 3);
  assert.equal(sweepForksSaid({ taken: ["sweep-2", "sweep-5", "sweep-6", "sweep-7"], made: ["sweep-5", "sweep-6", "sweep-7"], moved: mixed.moved, baseGeneration: 2 }), "Forks: sweep-2 reused, sweep-5 made by this call, sweep-6 made by this call, sweep-7 made by this call. Reused = a fork this checkout already had in which no candidate has run (a sweep whose candidates did not run leaves its forks unused). 3 made: one per candidate that had no unused fork.\nNot reused: sweep-4 (its code is at generation 4, the base's at 2: changed since the fork was made). railway_down fork=<name> removes one.");
  // Generations that could not be read rule nothing out.
  assert.deepEqual(sweepForks(forks.map(({ generation: _generation, ...fork }) => fork), [], 2).free.length, 4);
  // In the tool: the measure is tried in the base BEFORE the first fork is made, a failure answers there, and with a base that cannot be asked one fork goes first.
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("async function toolSweep"), source.indexOf("/** The reference a fork's measurement is compared with"));
  const triedAt = body.indexOf("const tried = measure ? measureTried(await runInSandbox(site, remote.record(site) ?? saved, plan, measureService, measureCommand!, 120, { look: true })");
  const refusedAt = body.indexOf('if (tried?.state === "failed") return { ...text(tried.said');
  const forkAt = body.indexOf("await toolFork(");
  const ensuredAt = body.indexOf("await ensure(oneFirst ? 1 : names.length)");
  assert.ok(triedAt > 0 && refusedAt > triedAt && forkAt > refusedAt && ensuredAt > refusedAt, "tried, refused, and only then a fork");
  assert.equal(body.match(/await toolFork\(/g)?.length, 1);
  assert.match(body, /const first = await runPair\(take\(names\.slice\(0, 1\)\)\[0\]!\);\n    if \(ranNothing\(first\) && \/the measurement did not run\/\.test\(first\.result\.note \?\? ""\)\) \{/);
  assert.match(body, /await ensure\(names\.length - 1\)/);
  assert.doesNotMatch(source, /one per candidate that had none/);
});

test("verified-is-the-last-check: a failed last check withdraws the pass and ship says so; on a copy the pass is its source's and ship sends it to check there first; status, plan and the hand-over note say the same sentence; the copy file follows", async () => {
  const { changesOf, describeChanges, lastCheckSaid, verifiedForShip } = await import("../../mcp/changes.ts");
  const server = await import("../../mcp/server.ts");
  const where = { generation: 3, applied: 3, state: "live" };
  const head = "d".repeat(40);
  const git = { where, branch: "launchpad-40c6", head, tree: "e".repeat(40), base: "b".repeat(40), commits: [], uncommitted: [], stat: "" };
  const reply = (extra: Record<string, unknown>) => changesOf({ request: async () => ({ ...git, ...extra }) } as never);
  const who = "sandbox 40c6e2e8";
  // 1. The last check failed: no `verified`, and the fact of the failure.
  const failed = await reply({ lastCheckFailed: { at: "2026-12-06T14:02:03.000Z", generation: 3, head, tree: "e".repeat(40), failures: ["Routes: web GET / -> http://web/: answered 500"] } });
  assert.equal(verifiedForShip(failed, "40c6e2e8-x", undefined), undefined);
  const failedSaid = "The last check of sandbox 40c6e2e8 FAILED at 2026-12-06 14:02:03 UTC (generation 3, commit dddddddd): not shippable until one passes. An earlier pass does not count: the last check is the answer. Fix what failed, railway_check, then ship.";
  assert.equal(server.notShippable(undefined, { head, uncommitted: [], lastCheckFailed: failed.lastCheckFailed }, who), failedSaid);
  // An earlier pass kept in this machine's file does not come back while the sandbox answers.
  const stale = { sandbox: "40c6e2e8-x", branch: "b", commit: head, tree: "e".repeat(40), base: "b".repeat(40), generation: 2, at: "2026-12-06T13:00:00.000Z", uncommitted: [] };
  assert.equal(verifiedForShip(failed, "40c6e2e8-x", stale), undefined);
  // 2. A copy: the record came with the disk.
  const copy = await reply({ verifiedInSource: { sandbox: "7e2d0001-aaaa-4bbb-8ccc-000000000001", at: "2026-12-06T12:52:19.000Z", generation: 2, head, tree: "e".repeat(40) } });
  assert.equal(verifiedForShip(copy, "40c6e2e8-x", stale), undefined, "it never lets a ship go");
  const copySaid = "Sandbox 40c6e2e8 is a copy, and its record is its source's: verified in sandbox 7e2d0001 at 2026-12-06 12:52:19 UTC (generation 2, commit dddddddd), not here. No check has run in this sandbox, on its own data: run railway_check in this sandbox first, then ship.";
  assert.equal(server.notShippable(undefined, { head, uncommitted: [], verifiedInSource: copy.verifiedInSource }, who), copySaid);
  assert.match(lastCheckSaid({ verifiedInSource: { ...copy.verifiedInSource!, sandbox: "" } }, who), /verified in the sandbox it was copied from \(the record names none\) at/);
  // 3. Exactly one of the three: `verified` present wins and nothing is said; none at all is the plain refusal.
  const passed = await reply({ verified: { generation: 3, head, tree: "e".repeat(40), clean: true, uncommitted: [], at: "2026-12-06T14:10:00.000Z" }, lastCheckFailed: failed.lastCheckFailed });
  assert.equal(passed.lastCheckFailed, undefined);
  assert.equal(lastCheckSaid(passed, who), "");
  assert.equal(server.notShippable(verifiedForShip(passed, "40c6e2e8-x", undefined), { head, uncommitted: [] }, who), "");
  assert.match(server.notShippable(undefined, { head, uncommitted: [] }, who), /^No passing railway_check is on record for sandbox 40c6e2e8/);
  // Status (by name or not) and the hand-over note carry the same sentence, through describeChanges and lastCheckSaid.
  assert.ok(describeChanges(failed).endsWith("\nThe last check of this sandbox FAILED at 2026-12-06 14:02:03 UTC (generation 3, commit dddddddd): not shippable until one passes. An earlier pass does not count: the last check is the answer. Fix what failed, railway_check, then ship."));
  assert.ok(describeChanges(copy).endsWith("on its own data: run railway_check in this sandbox first, then ship."));
  assert.doesNotMatch(describeChanges(passed), /FAILED|is a copy/);
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(source, /\.\.\.\(!record && lastCheckSaid\(changes\) \? \{ check: lastCheckSaid\(changes\) \} : \{\}\),/, "the hand-over note");
  assert.match(source, /const inSandbox = channel \? await Promise\.race\(\[changesOf\(channel, [^\n]*\n[^\n]*\n  const standing = lastCheckSaid\(inSandbox\);/, "the plan");
  // This machine's copy of the record follows the last check: written after a pass, removed when the daemon answers that it has none.
  assert.match(source, /if \(copy\) writeVerified\(cwd, copy\);\n    else if \(after\) dropVerified\(cwd, channel\.sandboxId\);/);
  assert.match(source, /if \(now && !record\) dropVerified\(cwd, channel\.sandboxId\);/);
  // A check on a copy is a real run: only the daemon's own `fromRecord` makes the result say NOT RUN AGAIN, and a copy's daemon never sends it.
  const { checkRanSaid } = await import("../../mcp/workspace.ts");
  assert.match(checkRanSaid({ passed: 17, failed: 0 }, 2, false), /^Every probe was RUN NOW/);
  assert.equal(source.match(/NOT RUN AGAIN/g)?.length ?? 0, 1, "only the schema's description of fresh names it; the words come from checkRanSaid, by fromRecord alone");
});

test("railway_sweep, from door B's S9 rerun (e16e27e): the first sweep on a base with no forks makes what it lacks and waits for ALL of them; forks it made are named in its result whatever happens; it never sends the agent to railway_fork", async () => {
  const { forksMadeSaid, forksShortSaid, forksToMake, sweepForks } = await import("../../mcp/fanout.ts");
  // The run's first call: four candidates, a base with no fork. The sweep makes four.
  assert.equal(forksToMake(4, sweepForks([], [], undefined).free.length, 0), 4);
  // What the run's refused sweep left: four sandboxes it had started, named in no result. Now each is named with how it stands.
  const made = [
    { label: "sweep-1", id: "4a887470-0000-4000-8000-000000000001", step: "ready" },
    { label: "sweep-2", id: "832e08c8-0000-4000-8000-000000000002", step: "failed", error: "rlocal up exited 1 in the fork" },
    { label: "sweep-3", id: "c1c9f0a7-0000-4000-8000-000000000003", step: "starting" },
    { label: "sweep-4", step: "failed", error: "the platform refused the copy" },
  ];
  assert.equal(
    forksShortSaid({ wanted: 4, ready: ["sweep-1"], made }),
    [
      "NO CANDIDATE WAS RUN: the sweep needs 4 unused forks that are ready and has 1 (sweep-1), after making the ones it lacked and waiting for them.",
      'Forks this call made: sweep-1 (sandbox 4a887470) ready and unused: the next sweep reuses it; sweep-2 (sandbox 832e08c8) FAILED (rlocal up exited 1 in the fork): it exists; railway_down fork="sweep-2" removes it; sweep-3 (sandbox c1c9f0a7) still coming up (starting): railway_status waits for it; the next sweep reuses it once it is ready; sweep-4 FAILED (the platform refused the copy): it was never made.',
      "Call railway_sweep again with the same arguments: it reuses every unused fork that is ready and makes only what is still missing. Do not call railway_fork for it.",
    ].join("\n"),
  );
  assert.equal(forksMadeSaid([]), "");
  assert.equal(forksMadeSaid(made.slice(0, 1), ["sweep-1"]), "Forks this call made: sweep-1 (sandbox 4a887470) given a candidate.");
  // In the tool.
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("async function toolSweep"), source.indexOf("/** The reference a fork's measurement is compared with"));
  // The wait is entered again until none is coming up: a fork that fails returns the wait early, and the others are still waited for.
  assert.match(body, /while \(coming\(\) && Date\.now\(\) < deadline\) await remote\.settle\(site, undefined, deadline, \{ failFast: false \}\);\n      if \(usable\(\)\.length >= count\) return true;/);
  // What failed is made again once, by the sweep itself.
  assert.match(body, /for \(let attempt = 0; attempt < 2; attempt \+= 1\) \{\n      const need = forksToMake\(count, usable\(\)\.length, coming\(\)\);/);
  // Too few after that: the sweep's own answer, with every fork it made; assign's "Make N more with railway_fork" is never reached with too few.
  assert.match(body, /if \(!\(await ensure\(oneFirst \? 1 : names\.length\)\)\) return \{ \.\.\.text\(forksShortSaid\(/);
  assert.ok(body.indexOf("if (!(await ensure(oneFirst ? 1 : names.length)))") < body.indexOf("assign(wanted"));
  // The labels are noted before a failed fork call can throw, and forks made but given no candidate are said in a sweep that ran.
  assert.ok(body.indexOf("madeLabels.push(") < body.indexOf('if (forked.isError) throw new Error(forked.content[0]?.text ?? "the forks could not be made");'));
  assert.match(body, /const idleMade = madeNow\(\)\.filter\(fork => !pairs\.some\(pair => pair\.fork === fork\.label\)\);/);
  // railway_fork waits for forks an earlier call is still making before it starts a job of its own, and says which.
  const fork = source.slice(source.indexOf("async function toolFork"), source.indexOf("async function toolSweep"));
  assert.ok(fork.indexOf("remote.forksInFlight(site).length && Date.now() < deadline; ) await remote.settle(") > 0 && fork.indexOf("remote.forksInFlight(site).length && Date.now() < deadline; ) await remote.settle(") < fork.indexOf("remote.startFork("));
  assert.match(fork, /Before starting, this call waited for \$\{waitedFor\.length\} fork/);
});

test("fork-job-borrows-the-servers-stream, the job's half: the fork job is told of the stream lent for the BASE and of no other; with none lent it is told nothing; only the fork job is told", async () => {
  const { forkJobEnv, lentFor, noteLent } = await import("../../mcp/remote.ts");
  const BASE = "c1d35258-8a16-4a9c-9875-644b72a0ea53";
  const FORK = "88fac559-91bf-4507-b478-1286f8956d1f";
  assert.deepEqual(forkJobEnv(BASE), {});
  noteLent(BASE, "/tmp/rl-123-c1d35258.sock");
  noteLent(FORK, "/tmp/rl-123-88fac559.sock");
  assert.deepEqual(forkJobEnv(BASE), { RLOCAL_VIA: "/tmp/rl-123-c1d35258.sock", RLOCAL_VIA_SANDBOX: BASE });
  assert.deepEqual(forkJobEnv(undefined), {});
  assert.deepEqual(forkJobEnv("another-sandbox"), {});
  // The lending stopped: the job is told nothing again and opens its own stream.
  noteLent(BASE, undefined);
  noteLent(FORK, undefined);
  assert.equal(lentFor(BASE), undefined);
  assert.deepEqual(forkJobEnv(BASE), {});
  const source = readFileSync(new URL("../../mcp/remote.ts", import.meta.url), "utf8");
  assert.match(source, /const job = spawnJob\(site, "sandbox-fork", args, forkJobPath\(site\), forkJobEnv\(record\(site\)\?\.id\)\);/);
  assert.equal(source.match(/forkJobEnv\(/g)?.length, 2, "its definition and the fork job: no other job is told");
});

test("fork-job-borrows-the-servers-stream, the server's half: the relay's own connection is lent, the job is told of the socket only once it listens, a failure to listen tells it nothing, and stopping closes the socket before the job could be told again", async () => {
  const server = await import("../../mcp/server.ts");
  const { forkJobEnv } = await import("../../mcp/remote.ts");
  const BASE = "c1d35258-8a16-4a9c-9875-644b72a0ea53";
  const connection = { request: async () => ({}) };
  const order: string[] = [];
  let handed: unknown;
  let release!: () => void;
  const listening = new Promise<void>(resolve => (release = resolve));
  const lend = (async (given: unknown, path: string) => {
    handed = given;
    await listening;
    order.push(`listening ${path}`);
    return { path, carried: () => 3, close: () => void order.push("closed") };
  }) as never;
  const lending = server.lendRelay(BASE, connection, lend, id => `/tmp/lent-${id.slice(0, 8)}.sock`);
  assert.equal(handed, connection, "the same connection object the relay holds, not a new one");
  assert.deepEqual(forkJobEnv(BASE), {}, "not told before the socket listens");
  release();
  const held = await lending;
  assert.equal(held?.carried(), 3);
  assert.deepEqual(forkJobEnv(BASE), { RLOCAL_VIA: "/tmp/lent-c1d35258.sock", RLOCAL_VIA_SANDBOX: BASE });
  // Stopped: the job is told nothing at once, and the socket is closed.
  server.stopLending(BASE, lending);
  assert.deepEqual(forkJobEnv(BASE), {});
  await lending;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ["listening /tmp/lent-c1d35258.sock", "closed"]);
  // A socket that cannot listen: nothing is told, nothing throws; the job opens its own stream.
  const failed = await server.lendRelay(BASE, connection, (async () => { throw new Error("EADDRINUSE"); }) as never, () => "/tmp/x.sock");
  assert.equal(failed, undefined);
  assert.deepEqual(forkJobEnv(BASE), {});
  server.stopLending(BASE, undefined);
  assert.equal(await server.lentCarried("no-such-sandbox"), undefined);
  // In the server: attach lends the connection the relay holds; detach stops lending BEFORE the relay stops; the exit closes what is lent.
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(source, /const connection = connectionTo\(target\);\n  const serving = holdRelay\(connection, /);
  assert.match(source, /lending: lendRelay\(box\.id, connection\) \}\);/);
  assert.match(source, /stopLending\(sandboxId, relays\.get\(sandboxId\)\?\.lending\);\n  relays\.get\(sandboxId\)\?\.serving\.stop\(\);/);
  assert.match(source, /process\.once\("exit", \(\) => \{\n  for \(const \[sandboxId, relay\] of relays\) stopLending\(sandboxId, relay\.lending\);/);
});

test("a container listing asks Docker only for the five fields that are read: never the whole row, whose Size makes the engine measure every container's writable layer", async () => {
  const { PS_COMMAND, PS_ROW, runScript } = (await import("../../mcp/fanout.ts")) as unknown as { PS_COMMAND: string; PS_ROW: string; runScript?: unknown };
  const { LOOK_COMMAND, parsePs } = await import("../../mcp/remote.ts");
  const { PS_FORMAT } = await import("../../src/docker.ts");
  void runScript;
  assert.equal(PS_ROW, PS_FORMAT, "the same five fields as the daemon's own listing (ac37dbb)");
  assert.deepEqual([...PS_ROW.matchAll(/\{\{json \.(\w+)\}\}/g)].map(match => match[1]), ["ID", "Names", "State", "Status", "Labels"]);
  assert.equal(PS_COMMAND, `docker ps -a --format '${PS_ROW}' 2>/dev/null`);
  assert.ok(LOOK_COMMAND.startsWith(`${PS_COMMAND}; echo __ps_done; `));
  // No listing in mcp/ asks for the whole row or for Size.
  const { readdirSync } = await import("node:fs");
  const files = readdirSync(new URL("../../mcp/", import.meta.url)).filter(name => name.endsWith(".ts"));
  assert.ok(files.includes("fanout.ts") && files.includes("remote.ts") && files.includes("server.ts"));
  for (const file of files) {
    const source = readFileSync(new URL(`../../mcp/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source.replace(/^\s*(\/\/|\*|\/\*).*$/gm, ""), /\{\{json \.\}\}|docker ps[^\n]*--size|\{\{\.Size\}\}/, file);
  }
  assert.equal(readFileSync(new URL("../../mcp/fanout.ts", import.meta.url), "utf8").match(/\$\{PS_COMMAND\}; echo __ps_done/g)?.length, 2, "both listings of a run's script");
  // What Docker prints in that format is all the parser needs: service, state, health, exit code, root; another project's rows are left out.
  const row = (id: string, names: string, state: string, status: string, labels: string) => JSON.stringify({ ID: id, Names: names, State: state, Status: status, Labels: labels });
  const listing = [
    row("a1", "launchpad-api-1", "running", "Up 2 minutes (healthy)", "com.docker.compose.project=launchpad,com.docker.compose.service=api,dev.railway.local.root=/work/launchpad"),
    row("b2", "launchpad-db-1", "exited", "Exited (137) 3 seconds ago", "com.docker.compose.project=launchpad,com.docker.compose.service=db"),
    row("c3", "other-db-1", "running", "Up 1 hour", "com.docker.compose.project=other,com.docker.compose.service=db"),
    "not a row",
  ].join("\n");
  assert.deepEqual(parsePs(listing, "launchpad"), [
    { id: "a1", service: "api", name: "launchpad-api-1", state: "running", health: "healthy", exitCode: 0, root: "/work/launchpad" },
    { id: "b2", service: "db", name: "launchpad-db-1", state: "exited", health: "", exitCode: 137, root: "" },
  ]);
});

test("a call that names no target follows the checkout's own sandbox record (a sandbox started by the CLI leaves no record of this server's); what says otherwise still wins; a live local slice is never replaced in silence", async () => {
  const { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const server = await import("../../mcp/server.ts");
  const sandbox = { id: "c1d35258-8a16-4a9c-9875-644b72a0ea53", name: "launchpad-5bf6" };
  const choose = server.chooseTarget;
  // 1. The gap (the client owner's door-B run): no target, no record of this server's, no default, a sandbox on the client's record.
  assert.deepEqual(choose({ sandbox }), { target: "sandbox" });
  // 2. Nothing at all: this machine, as before.
  assert.deepEqual(choose({}), { target: "local" });
  // 3. What says otherwise wins, in order: the call, this server's record, another instance's start, the default.
  assert.deepEqual(choose({ asked: "local", file: "sandbox", env: "sandbox", sandbox }), { target: "local" });
  assert.deepEqual(choose({ file: "local", env: "sandbox", sandbox }), { target: "local" });
  assert.deepEqual(choose({ file: "sandbox", env: "local" }), { target: "sandbox" });
  assert.deepEqual(choose({ otherInstance: true, env: "local" }), { target: "sandbox" });
  assert.deepEqual(choose({ env: "local", sandbox }), { target: "local" });
  assert.deepEqual(choose({ env: "sandbox" }), { target: "sandbox" });
  assert.deepEqual(choose({ env: "anything-else", sandbox }), { target: "sandbox" }, "a default that names neither chooses nothing");
  // 4. Both live and nothing chooses: the question, with both named; any of the above answers it.
  const both = choose({ sandbox, localPid: 4242 });
  assert.equal("ask" in both && both.ask, 'This checkout has BOTH a local slice running on this machine (its daemon, pid 4242) and a sandbox on record (launchpad-5bf6 (c1d35258)), and nothing says which this call is for: no target on the call, no start recorded by this server, no default. Nothing was done. Say which: pass target="sandbox" or target="local" on this call. railway_status target="sandbox" says whether that sandbox still exists.');
  assert.deepEqual(choose({ asked: "sandbox", sandbox, localPid: 4242 }), { target: "sandbox" });
  assert.deepEqual(choose({ env: "local", sandbox, localPid: 4242 }), { target: "local" });
  assert.deepEqual(choose({ localPid: 4242 }), { target: "local" }, "a local slice and no sandbox: nothing to ask");
  // 5. A tool that acts on a sandbox and nothing else (fork, sweep, save) has nothing to ask: a local slice cannot be forked.
  assert.deepEqual(choose({ sandbox, localPid: 4242, only: true }), { target: "sandbox" });
  assert.deepEqual(choose({ file: "local", sandbox, only: true }), { target: "local" }, "this server's own record still wins");
  // 6. A call that may START something (railway_up, railway_plan) is not sent to a sandbox by a record alone: a record can outlive its sandbox.
  assert.deepEqual(choose({ sandbox, starts: true }), { target: "local" });
  assert.deepEqual(choose({ file: "sandbox", starts: true }), { target: "sandbox" });
  // Through the tools, on a checkout as `rlocal sandbox up` leaves it: the client's record and no target file. railway_fork
  // no longer refuses with "Forking needs the project to be running in a sandbox" (it goes on to the sandbox's own checks).
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-cli-started-")));
  const env = { target: process.env.RAILWAY_MCP_TARGET, backend: process.env.RLOCAL_SANDBOX_TARGET };
  delete process.env.RAILWAY_MCP_TARGET;
  process.env.RLOCAL_SANDBOX_TARGET = "raildev";
  try {
    mkdirSync(join(root, ".railway", "local"), { recursive: true });
    writeFileSync(join(root, ".railway", "railway.ts"), "export default {};\n");
    const { sandboxOnRecord } = await import("../../mcp/remote.ts");
    assert.equal(sandboxOnRecord(join(root, ".railway", "local")), undefined);
    const before = (await server.callTool("railway_fork", { cwd: root }).catch((error: Error) => ({ content: [{ text: error.message }] }))) as { content: Array<{ text: string }> };
    assert.match(before.content[0]!.text, /Forking needs the project to be running in a sandbox/, "no sandbox on record: the old words, which are true");
    const { readdirSync } = await import("node:fs");
    void readdirSync;
  } finally {
    if (env.target === undefined) delete process.env.RAILWAY_MCP_TARGET;
    else process.env.RAILWAY_MCP_TARGET = env.target;
    if (env.backend === undefined) delete process.env.RLOCAL_SANDBOX_TARGET;
    else process.env.RLOCAL_SANDBOX_TARGET = env.backend;
    rmSync(root, { recursive: true, force: true });
  }
  // In the server: every tool resolves through the one function; the sandbox-only tools say so; the two that start say so.
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.equal(source.match(/targetOf\(\{\}, options, \{ only: true \}\) !== "sandbox"/g)?.length, 3, "save, fork, sweep");
  assert.equal(source.match(/targetOf\(input, options, \{ starts: true \}\) === "sandbox"/g)?.length, 2, "plan, up");
  assert.doesNotMatch(source, /targetOf\(\{\}, options\) !== "sandbox"/);
  assert.match(source, /const sandbox = remote\.sandboxOnRecord\(stateDir\);/);
  assert.match(source, /if \(error instanceof WhichTarget\) throw error;/);
});

test("railway_fork starts its job before the room check answers when a recent count says the plan has room; the check goes first only when it could refuse; each wait before the start is marked", async () => {
  const { roomFirst, ROOM_FRESH_MS, ROOM_MARGIN } = await import("../../mcp/server.ts");
  const now = 1_800_000_000_000;
  // No count yet, or an old one: the check goes first, as before.
  assert.equal(roomFirst(undefined, 4, now), true);
  assert.equal(roomFirst({ at: now - ROOM_FRESH_MS - 1, live: 1, limit: 100 }, 4, now), true);
  // Door B's run (33-B2): the plan allows 100, one was running, four asked: the job starts at once.
  assert.equal(roomFirst({ at: now - 7000, live: 1, limit: 100 }, 4, now), false);
  // Near the limit the check could refuse, so it goes first: others may have made sandboxes since the count.
  assert.equal(roomFirst({ at: now - 7000, live: 100 - 4 - ROOM_MARGIN, limit: 100 }, 4, now), false);
  assert.equal(roomFirst({ at: now - 7000, live: 100 - 4 - ROOM_MARGIN + 1, limit: 100 }, 4, now), true);
  assert.equal(roomFirst({ at: now - 7000, live: 99, limit: 100 }, 4, now), true);
  // A platform that names no limit cannot be the reason for a refusal here.
  assert.equal(roomFirst({ at: now - 7000, live: 60 }, 4, now), false);
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  const fork = source.slice(source.indexOf("async function toolFork"), source.indexOf("async function toolSweep"));
  // Asked first: awaited before the job is started, and it still refuses. Beside the start: awaited only after startFork.
  assert.match(fork, /let room = first \? await asking : undefined;/);
  assert.ok(fork.indexOf("let room = first ? await asking : undefined;") < fork.indexOf("remote.startFork(") && fork.indexOf("remote.startFork(") < fork.indexOf("if (!first) room = await asking;"));
  assert.match(fork, /if \(room\?\.limit !== undefined && room\.live\.length \+ count > room\.limit\) throw new Error\(`The plan lets/);
  assert.match(fork, /THE PLAN MAY REFUSE SOME OF THESE/);
  // The marks: every wait between the tool call and the job's start, in the trace.
  assert.match(fork, /trace\(\{ fork: \{ beforeStart: \{ \.\.\.marks, totalMs: Date\.now\(\) - began \} \} \}\);/);
  for (const mark of ["siteMs", "connectMs", "roomMs", "earlierForksMs", "spawnMs"]) assert.ok(fork.includes(`marks.${mark}`) || fork.includes(`{ ${mark}:`), mark);
  // A status of the sandbox asks ahead, at most once a minute, and is never waited for.
  assert.match(source, /\(seen && Date\.now\(\) - seen\.at < 60_000\)\) return;\n  void askRoom\(environment, project\);/);
});

test("the app's Keep: the fork its own press kept counts as kept at once, and the picture is asked for again after any refresh already in flight (found live: the frame offered Keep again)", () => {
  const app = readFileSync(new URL("../../mcp/app/canvas.html", import.meta.url), "utf8");
  // A tree asked for before the keep ended has no kept fork: the frame's own press decides until a newer tree does.
  assert.match(app, /const kept = tree\.forks\.find\(fork => fork\.kept \|\| \(S\.keptLabel && fork\.label === S\.keptLabel\)\);/);
  assert.match(app, /canKeep: fork => Boolean\(S\.caps\.serverTools\) && !kept && fork\.state === "ready"/);
  const keep = app.slice(app.indexOf("async function keepFork"), app.indexOf('document.addEventListener("click", event => {\n    const keep'));
  const order = ["S.keptLabel = label;", "render();", "for (let waited = 0; S.refreshing && waited < 30000;", "if (!(await refresh(true))) render();"].map(piece => keep.indexOf(piece));
  assert.ok(order.every((at, index) => at > 0 && (index === 0 || at > order[index - 1]!)), JSON.stringify(order));
});

test("railway_down fork=<the base> is refused before anything is touched: the base is not a fork (found live: the client destroyed the base and every fork under words that said the base was untouched)", async () => {
  const { baseIsNotAFork } = await import("../../mcp/server.ts");
  // A fork: no refusal.
  assert.equal(baseIsNotAFork("way-a", false, ["way-a", "way-b"]), "");
  // The base, by the word or by its id: refused, with what does delete what.
  const none = baseIsNotAFork("base", true, []);
  assert.match(none, /^Nothing was deleted or stopped\. fork="base" names the base sandbox, and the base is not a fork/);
  assert.match(none, /To delete the base sandbox itself, call railway_down destroy=true with no fork\. To stop the containers and keep the sandbox, call railway_down with no fork and no destroy\.$/);
  const two = baseIsNotAFork("65cb64c9-d3b3-4d12-a8a1-cace5e6d1da1", true, ["f-pass", "t-1"]);
  assert.match(two, /deletes one fork \(f-pass, t-1\) and leaves the base/);
  assert.match(two, /destroy=true with no fork \(that deletes its 2 forks too: f-pass, t-1\)/);
  assert.match(baseIsNotAFork("base", true, ["f-pass"]), /\(that deletes its fork too: f-pass\)/);
  // The order in the tool: resolved and refused before a start is cancelled, a cache dropped or the client run; destroy=true does not get past it.
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  const down = source.slice(source.indexOf("async function sandboxDown"), source.indexOf("async function sandboxDown") + 9000);
  const at = (piece: string): number => down.indexOf(piece);
  assert.ok(at("const notAFork = fork ? baseIsNotAFork(fork, remote.boxOf(site, fork)?.id === saved.id,") > 0);
  assert.ok(at("if (notAFork) return {") < at("const cancelled = remote.cancelUp(site, fork);") && at("const cancelled = remote.cancelUp(site, fork);") < at('"--box", fork]') && at('"--box", fork]') < at("if (input.destroy === true) {"));
  assert.match(down, /if \(notAFork\) return \{ \.\.\.text\([^\n]*destroyed: false, state: "refused" \}\), isError: true \};/);
});

test("a live report never carries a path under the home directory: the harnesses' redaction writes it with ~", async () => {
  const { homeAsTilde, redactHome } = await import("./redact.ts");
  const home = "/Users/someone";
  assert.equal(homeAsTilde(`started from another directory (${home}/Code/railway-local/demo, as "launchpad")`, [home]), 'started from another directory (~/Code/railway-local/demo, as "launchpad")');
  assert.equal(homeAsTilde(`${home} and ${home}/a and /private${home}/b`, [home, `/private${home}`]), "~ and ~/a and ~/b");
  assert.equal(homeAsTilde("/tmp/x and /var/folders/y", [home]), "/tmp/x and /var/folders/y");
  // An empty or root home replaces nothing.
  assert.equal(homeAsTilde("/a/b", ["", "/"]), "/a/b");
  // With this machine's own home, and through a run's redaction (what every check, note and report line goes through).
  const { homedir } = await import("node:os");
  const run = redactHome({ redact: (text: string) => text.replace("token=abc123456", "token=<redacted>") });
  assert.equal(run.redact(`token=abc123456 at ${homedir()}/Code/x`), "token=<redacted> at ~/Code/x");
  // Every live harness of the tools wraps its run.
  for (const name of ["inside-live", "owed-live", "lastcheck-live", "down-base-live"]) assert.match(readFileSync(new URL(`./${name}.ts`, import.meta.url), "utf8"), /const run = redactHome\(newRun\("/, name);
});

test("a status feeds the fork that follows it: the count is asked as the status STARTS, and a fork that comes while it is still out joins that question (found live, run 34-P: 2.3 to 2.9 s waited on a second question)", async () => {
  const { askOnce } = await import("../../mcp/server.ts");
  const flying = new Map<string, Promise<number>>();
  let asked = 0;
  let answer: (value: number) => void = () => {};
  const ask = (): Promise<number> => {
    asked += 1;
    return new Promise<number>(resolve => {
      answer = resolve;
    });
  };
  // The status asks; the fork arrives before the answer: one question, the same answer to both.
  const first = askOnce(flying, "env-1", ask);
  const second = askOnce(flying, "env-1", ask);
  assert.equal(asked, 1);
  assert.equal(first, second);
  // Another environment is its own question.
  void askOnce(flying, "env-2", () => Promise.resolve(7));
  assert.equal(asked, 1);
  answer(3);
  assert.equal(await first, 3);
  assert.equal(await second, 3);
  // Once answered, the next asker asks again (the count is then as old as roomFirst allows, not older).
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(flying.has("env-1"), false);
  void askOnce(flying, "env-1", ask);
  assert.equal(asked, 2);
  // A question that fails is cleared too, and its failure is the asker's.
  const failing = askOnce(flying, "env-3", () => Promise.reject(new Error("no answer")));
  await assert.rejects(failing, /no answer/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(flying.has("env-3"), false);
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  // In the status: asked before the wait and the look at the sandbox, by every call that is not a view's refresh, whichever sandbox or fork it names.
  const warm = source.indexOf("if (!input.view) warmRoom(remote.record(site)?.environment, remote.record(site)?.project);");
  assert.ok(warm > 0 && warm < source.indexOf("await remote.settle(site, fork, deadline, { onProgress:") && warm < source.indexOf("const byExec = () => remote.snapshot({ tool: forksView"));
  assert.equal(source.split("warmRoom(remote.record(site)").length, 2, "asked in one place");
  // The room question itself goes through askOnce, keyed by the environment.
  assert.match(source, /const askRoom = \(environment: string, project\?: string\): Promise<Room> =>\n  askOnce\(roomAsking, environment, \(\) =>/);
  assert.match(source, /\(seen && Date\.now\(\) - seen\.at < 60_000\)\) return;\n  void askRoom\(environment, project\);/);
});

test("a route the router last saw failing BEFORE the last passing check is history: after the verdict, never the lead of a passing check (found live: the pass after an outage led with the outage's 503)", async () => {
  const { seenSaid, describeSeen } = await import("../../mcp/pages.ts");
  const { describeRun } = await import("../../mcp/workspace.ts");
  const old = { service: "api", method: "GET", path: "/health", status: 503, count: 1, lastAt: "2026-12-06T21:27:04.916Z", beforeLastPass: true };
  const live = { service: "web", method: "GET", path: "/u/ada", status: 500, count: 3, lastAt: "2026-12-06T21:40:00.000Z" };
  // Only history: nothing leads, and the history says when and that the pass came after.
  const history = seenSaid({ generation: 1, errors: [old] });
  assert.equal(history.now, "");
  assert.equal(history.before, "History, not a failure now: before the last passing check the sandbox's router had counted, on generation 1: GET api /health answered 503 (1 time, last at 21:27:04 UTC). The check that passed came after it.");
  assert.equal(describeSeen({ generation: 1, errors: [old] }), "");
  // Both: the route failing since the pass leads as before; the old one is history.
  const both = seenSaid({ generation: 1, errors: [live, old] });
  assert.match(both.now, /^REQUESTS FAILED on generation 1, by the sandbox's own router's count: GET web \/u\/ada answered 500 \(3 times\)\. Something a person/);
  assert.ok(!both.now.includes("/health"));
  assert.match(both.before, /GET api \/health answered 503/);
  // No mark from the daemon (an older one): as before, it leads.
  assert.match(seenSaid({ generation: 1, errors: [{ ...old, beforeLastPass: undefined }] }).now, /REQUESTS FAILED[^\n]*\/health answered 503 \(1 time\)/);
  assert.deepEqual(seenSaid(undefined), { now: "", before: "" });
  assert.deepEqual(seenSaid({ generation: 1, errors: [{ path: "/x", status: 404, count: 2, beforeLastPass: true }] }), { now: "", before: "" });
  // railway_run: the history line is last, after the check's verdict, and there is no REQUESTS FAILED for it.
  const ran = describeRun({ where: { branch: "b", generation: 1, applied: 1 }, exitCode: 0, output: "ok", ranOn: 1, seen: { generation: 1, errors: [old] }, check: { passed: 12, failed: 0 } } as never);
  assert.ok(!ran.includes("REQUESTS FAILED"));
  assert.ok(ran.indexOf("Check: all 12 passed") > 0 && ran.indexOf("Check: all 12 passed") < ran.indexOf("History, not a failure now"));
  // railway_check: the daemon's count read WITH the check replaces the one read before it; history goes after the verdict.
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(source, /routerSaw = seenSaid\(checked\.seen\);/);
  assert.match(source, /const body = \[pages\.failed \? pages\.text : "", routerSaw\.now, lead, answer\.content\[0\]\.text, pages\.failed \? "" : pages\.text, routerSaw\.before, note\]/);
  assert.match(source, /text: said_, said, \.\.\.\(reply\.seen \? \{ seen: reply\.seen \} : \{\}\), \.\.\.carried \};/);
});

test("this server never reaches the production platform: a start there is refused in words before anything is recorded or started, every way to the platform refuses the same on every path, and nothing in mcp/ can spawn the production CLI's sandbox commands", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const remote = await import("../../mcp/remote.ts");
  const said = 'Nothing was done: this server would make or reach a sandbox on Railway\'s production platform (it was started without RLOCAL_SANDBOX_TARGET=raildev), and it does neither there. A sandbox holds the workspace, and that exists on Railway\'s development environment only, for now; production is never written. Start this server with RLOCAL_SANDBOX_TARGET=raildev for a sandbox, or work on this machine: target="local".';
  assert.equal(remote.backendRefusal("railway"), said);
  assert.equal(remote.backendRefusal("raildev"), undefined);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-no-workspace-")));
  mkdirSync(join(root, ".railway"), { recursive: true });
  writeFileSync(join(root, ".railway/railway.ts"), "export default {};\n");
  const env = { backend: process.env.RLOCAL_SANDBOX_TARGET, workspace: process.env.RAILWAY_MCP_WORKSPACE, target: process.env.RAILWAY_MCP_TARGET };
  delete process.env.RLOCAL_SANDBOX_TARGET;
  delete process.env.RAILWAY_MCP_TARGET;
  delete process.env.RAILWAY_MCP_WORKSPACE;
  const server = await import("../../mcp/server.ts");
  try {
    assert.equal(remote.sandboxBackend(), "railway", "unset, this server's sandboxes are on production");
    assert.equal(remote.backendRefusal(), said);
    // The refusal does not depend on any mode: the old switch is read nowhere, and whatever it says production is refused.
    for (const value of ["0", "1", ""]) {
      process.env.RAILWAY_MCP_WORKSPACE = value;
      assert.equal(remote.backendRefusal(), said, JSON.stringify(value));
      await assert.rejects(remote.connect(), error => (error as Error).message === said);
    }
    assert.equal((remote as Record<string, unknown>).escapeRefusal, undefined, "the escape's refusal is deleted with the escape");
    delete process.env.RAILWAY_MCP_WORKSPACE;
    const up = (await server.callTool("railway_up", { cwd: root, target: "sandbox" })) as { content: Array<{ text: string }>; isError?: boolean };
    assert.equal(up.isError, true);
    assert.equal(up.content[0]!.text, said);
    // Nothing recorded, nothing started: no target file says "sandbox", and no job was written.
    assert.equal(existsSync(join(root, ".railway", "local", "mcp")), false, "the refusal came before the target was recorded and before a job");
    // The ways to the platform themselves: a command of rlocal's, and the server's own connection.
    const site = { root, stateDir: join(root, ".railway", "local") } as never;
    await assert.rejects(remote.runCli(site, ["sandbox", "destroy", "--target", remote.sandboxBackend()], 1000), error => (error as Error).message === said);
    await assert.rejects(remote.connect(), error => (error as Error).message === said);
    assert.equal(remote.isConnected(), false);
    // A command run in a sandbox through the CLI, by each of the server's ways to it (one that connects by itself, one that did not before): refused, nothing spawned.
    const box = { id: "00000000-0000-4000-8000-000000000000", domains: {} } as never;
    await assert.rejects(remote.shellIn(site, box, "true"), error => (error as Error).message === said);
    await assert.rejects(remote.rlocalIn(site, box, ["status"]), error => (error as Error).message === said);
    await assert.rejects(remote.checkIn(site, box), error => (error as Error).message === said);
    assert.equal(await remote.fullFeedOf(site, box), undefined, "a read that fails soft says nothing, and it too stopped at the refusal");
    // Pinned in the source, in the manner of the architecture test's list. The production CLI is spawned by src/sandbox.ts
    // only, through whatever `useTarget` last aimed (production until aimed). So: mcp/ aims it at raildev by name, in
    // one place, after the refusal; the client's exec is called in one place, after that connection; no file of mcp/
    // spawns the CLI itself; and no mode switch is left for a path around any of it.
    const { readFileSync, readdirSync } = await import("node:fs");
    const dir = join(import.meta.dirname, "..", "..", "mcp");
    const sources = Object.fromEntries(readdirSync(dir).filter(name => name.endsWith(".ts")).map(name => [name, readFileSync(join(dir, name), "utf8")]));
    const calls = (pattern: RegExp): string[] => Object.entries(sources).flatMap(([name, source]) => [...source.matchAll(pattern)].map(match => `${name}: ${match[0]}`));
    assert.deepEqual(calls(/\buseTarget\([^)]*\)/g), ['remote.ts: useTarget("raildev")']);
    assert.deepEqual(calls(/\bexecThroughCli\((?!\.\.\.args\))/g), [], "the client's exec is called only by the one guarded function");
    assert.match(sources["remote.ts"]!, /async function execIn\(\.\.\.args: Parameters<typeof execThroughCli>\): ReturnType<typeof execThroughCli> \{\n  await connect\(\);\n  return execThroughCli\(\.\.\.args\);\n\}/);
    assert.match(sources["remote.ts"]!, /connecting \?\?= \(async \(\) => \{\n    refuseBackend\(\);\n[^\n]*\n    await mintToken\(\);\n    await useTarget\("raildev"\);/);
    assert.deepEqual(Object.keys(sources).filter(name => /from "\.\.\/src\/sandbox\.ts"/.test(sources[name]!) && /\bexecIn\b|\bexecStreaming\b/.test(sources[name]!.split("\n").filter(line => line.includes('from "../src/sandbox.ts"')).join("\n"))), ["remote.ts"], "only mcp/remote.ts imports the client's exec");
    assert.deepEqual(calls(/spawn(?:Sync)?\(\s*["'`]railway["'`]/g), [], "no file of mcp/ spawns the railway CLI");
    assert.deepEqual(calls(/["'`]--target["'`], ["'`]railway["'`]|target: "railway"|"sandbox", "exec"/g), [], "no command of rlocal's is built for production, and no sandbox exec is built here");
    assert.deepEqual(calls(/workspaceMode|checkStands/g), [], "no mode switch, and nothing of the old path's check");
    assert.deepEqual(Object.keys(sources).filter(name => /RAILWAY_MCP_WORKSPACE|RLOCAL_WORKSPACE/.test(sources[name]!)), [], "neither switch is named in mcp/: there is one path");
    assert.equal(existsSync(join(root, ".railway", "local", "mcp")), false);
  } finally {
    for (const [key, name] of [["backend", "RLOCAL_SANDBOX_TARGET"], ["workspace", "RAILWAY_MCP_WORKSPACE"], ["target", "RAILWAY_MCP_TARGET"]] as const) {
      if (env[key] === undefined) delete process.env[name];
      else process.env[name] = env[key];
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("the fork tree's line about code is each repository's own word: same code only at one tree with nothing uncommitted, and nothing when either did not answer", async () => {
  const { codeAgainstBase } = await import("../../mcp/changes.ts");
  const at = (head: string, tree: string, uncommitted: string[] = [], branch = "launchpad-a") => ({ branch, head, tree, uncommitted: uncommitted.map(path => ({ code: " M", path })) });
  const base = at("9a0b7f3aaaaaaaa", "t1");
  assert.equal(codeAgainstBase(base, at("9a0b7f3aaaaaaaa", "t1")), "same code as base");
  assert.equal(codeAgainstBase(base, at("9a0b7f3aaaaaaaa", "t1", ["a.ts", "b.ts"])), "same commit as base (9a0b7f3); 2 uncommitted files here");
  assert.equal(codeAgainstBase(at("9a0b7f3aaaaaaaa", "t1", ["c.ts"]), at("9a0b7f3aaaaaaaa", "t1")), "same commit as base (9a0b7f3); 1 uncommitted file in base");
  assert.equal(codeAgainstBase(base, at("4c1d9e2bbbbbbbb", "t2", ["a.ts"])), "code differs from base: launchpad-a at 4c1d9e2, base at 9a0b7f3; 1 uncommitted file here");
  // Two commits that hold the same tree are the same code.
  assert.equal(codeAgainstBase(base, at("4c1d9e2bbbbbbbb", "t1")), "same code as base");
  // Not asked, or not answered in time: no line, never "same".
  assert.equal(codeAgainstBase(undefined, at("4c1d9e2bbbbbbbb", "t2")), undefined);
  assert.equal(codeAgainstBase(base, undefined), undefined);
  assert.equal(codeAgainstBase(base, at("4c1d9e2bbbbbbbb", "")), undefined);
  // Nothing in mcp/ reads the sync manifests any more.
  const { readFileSync, readdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = join(import.meta.dirname, "..", "..", "mcp");
  for (const name of readdirSync(root).filter(file => file.endsWith(".ts"))) assert.doesNotMatch(readFileSync(join(root, name), "utf8"), /treeDifference/, name);
});

test("an edit's result passes the daemon's per-service modes through and says where the edit goes: a dev server, a restart or a build; never that it is live or verified", async () => {
  const { describeEdit, describeModes } = await import("../../mcp/workspace.ts");
  assert.equal(describeModes(undefined), "");
  assert.equal(describeModes({}), "");
  const said = describeModes({ api: "dev server", worker: "restarts on edit", web: "production image" });
  assert.equal(said, "api takes it in its dev server, which reloads by itself (no build); worker is restarted on it (no build); web is rebuilt for it (it runs its production image). railway_run and railway_check wait for that, so verify next.");
  assert.doesNotMatch(said, /verified|is live|now live/i);
  // A mode this server does not know is said as the daemon gave it.
  assert.match(describeModes({ api: "something new" }), /^api: something new\./);
  const where = { root: "/work/x", sandbox: { id: "4aa004c5-0000-0000-0000-000000000000" }, generation: 2, applied: 1 } as never;
  const operations = [{ op: "replace" as const, path: "a.ts", old: "x", new: "y" }];
  // With modes, they are the sentence; "Rebuilding" is not also said. Without them, the words are as they were.
  const withModes = describeEdit({ where, ok: true, generation: 2, rebuilds: [], modes: { api: "dev server" } }, operations);
  assert.match(withModes, /That is generation 2\. api takes it in its dev server/);
  assert.doesNotMatch(withModes, /Rebuilding|nothing is rebuilt/);
  assert.match(describeEdit({ where, ok: true, generation: 2, rebuilds: ["api"] }, operations), /Rebuilding api for it/);
  // Through the tool: structuredContent.modes is the daemon's object, as given.
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { StandInDaemon } = await import("./daemon.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-modes-")));
  mkdirSync(join(root, ".railway"), { recursive: true });
  writeFileSync(join(root, ".railway/railway.ts"), "export default {};\n");
  const daemon = new StandInDaemon({ "svc/a.ts": "one\ntwo\n" });
  const modes = { api: "dev server", web: "production image" };
  const channel = {
    request: async (route: string, body: Record<string, unknown>) => {
      const reply = (await daemon.request(route, body)) as Record<string, unknown>;
      return route === "/edit" && reply.ok ? { ...reply, modes } : reply;
    },
  };
  const before = process.env.RAILWAY_MCP_WORKSPACE;
  delete process.env.RAILWAY_MCP_WORKSPACE;
  const server = await import("../../mcp/server.ts");
  server.setWorkspaceChannels(() => channel as never);
  try {
    const edited = await server.callTool("railway_edit", { cwd: root, target: "sandbox", edits: [{ path: "svc/a.ts", old: "two", new: "TWO", hash: hashOf(daemon.files.get("svc/a.ts")!) }] });
    assert.deepEqual((edited.structuredContent as { modes?: unknown }).modes, modes);
    assert.match(edited.content[0]!.text, /api takes it in its dev server, which reloads by itself \(no build\); web is rebuilt for it/);
    // A daemon that sends none (today's): no field, the earlier words.
    server.setWorkspaceChannels(() => daemon as never);
    const plain = await server.callTool("railway_edit", { cwd: root, target: "sandbox", edits: [{ path: "svc/a.ts", old: "one", new: "ONE", hash: hashOf(daemon.files.get("svc/a.ts")!) }] });
    assert.equal("modes" in (plain.structuredContent as object), false);
  } finally {
    if (before !== undefined) process.env.RAILWAY_MCP_WORKSPACE = before;
    server.setWorkspaceChannels(undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("the dev loop in words: status says each service's mode and how it was chosen, a failed dev server leads a failure, live is never said as verified, and railway_run dev= sets a dev command with one request", async () => {
  const { describeDev, describeDevSet, describeRun, devFailure, devOf, devRequest, RUN_PROPERTIES } = await import("../../mcp/workspace.ts");
  // /state as the daemon gives it (the names are the daemon's).
  const state = {
    where: {},
    modes: {
      api: { mode: "dev server", chosen: "Its package.json has a dev script, so it runs as a dev server.", command: "bun --hot src/index.ts", reloadSeenAt: "2026-12-06T23:40:01.000Z" },
      web: { mode: "production image", chosen: "No dev command was found for it, so an edit rebuilds its image. A dev command can be given." },
      worker: { mode: "restarts on edit", chosen: "It was restarted on the edit. A dev command can be given.", failed: { at: "2026-12-06T23:41:07.000Z", lines: ["error: Cannot find module './queue'", "  at worker.ts:3"] } },
      broken: { nothing: true },
    },
    lastLive: { generation: 7, kind: "sync", ms: 412, at: "2026-12-06T23:40:01.000Z", synced: { api: { how: "reload seen", confirmed: true, said: "the dev server's own reload was seen in its output after the write, and it is healthy", ms: 380 } } },
  };
  const dev = devOf(state);
  assert.deepEqual(Object.keys(dev.modes!), ["api", "web", "worker"], "a row without a mode is not a mode");
  const said = describeDev(dev);
  assert.equal(
    said,
    [
      "How each service takes an edit (this is not a check: only railway_check verifies):",
      "  api: dev server (bun --hot src/index.ts). Its package.json has a dev script, so it runs as a dev server.",
      "  web: production image. No dev command was found for it, so an edit rebuilds its image. A dev command can be given.",
      "  worker: restarts on edit. It was restarted on the edit. A dev command can be given.",
      "  worker's DEV SERVER FAILED at 23:41:07 UTC:",
      "    error: Cannot find module './queue'",
      "      at worker.ts:3",
      "The last edit (generation 7) was made live with no build in 412 ms: api: the dev server's own reload was seen in its output after the write, and it is healthy.",
    ].join("\n"),
  );
  // Live is not verified: the word appears once, to say what this is not.
  assert.equal(said.split(/verif/i).length - 1, 1);
  // A build made the last edit live: nothing is said of a sync. No modes (a daemon without the dev loop): nothing at all.
  assert.doesNotMatch(describeDev({ modes: dev.modes, lastLive: { generation: 8, kind: "build", ms: 9000 } }), /made live/);
  assert.equal(describeDev(devOf({ where: {} })), "");
  assert.equal(describeDev(devOf(undefined)), "");
  // A dev server that broke arrives as buildFailed; its first line is the daemon's sentence and leads.
  const broke = { generation: 9, service: "api", lines: ["api's dev server failed after the edit: it exited 1", "SyntaxError: Unexpected token", "  at src/index.ts:12"] };
  assert.equal(devFailure(broke), "api's dev server failed after the edit: it exited 1");
  assert.equal(devFailure({ lines: ["api's dev server failed after it was restarted on the edit: not healthy in 30 s"] }), "api's dev server failed after it was restarted on the edit: not healthy in 30 s");
  assert.equal(devFailure({ lines: ["error TS2304: Cannot find name 'x'"] }), undefined);
  assert.equal(devFailure(undefined), undefined);
  const where = { root: "/work/x", sandbox: { id: "4aa004c5-0000-0000-0000-000000000000" }, generation: 9, applied: 8 } as never;
  const notRun = describeRun({ where, buildFailed: broke } as never);
  assert.match(notRun, /NOT RUN: api's dev server failed after the edit: it exited 1\. Generation 9 is not running, so nothing was checked or run on it \(a command with no check still runs, in the workspace or in a service that is running, against what ran before the failed edit\): fix it with railway_edit \(the code it could not start on\) and run this again\.\nThis is the dev server failing, not your command:\n  SyntaxError: Unexpected token/);
  assert.doesNotMatch(notRun, /failed to build/);
  assert.match(describeRun({ where, buildFailed: { generation: 9, service: "api", lines: ["error TS2304"] } } as never), /NOT RUN: generation 9 failed to build \(api\)/);
  // The one argument: a command, "image", or "auto".
  assert.deepEqual(devRequest("api", " bun --hot src/index.ts "), { service: "api", command: "bun --hot src/index.ts" });
  assert.deepEqual(devRequest("api", "image"), { service: "api", forbid: true });
  assert.deepEqual(devRequest("api", "auto"), { service: "api", clear: true });
  assert.match(RUN_PROPERTIES.dev.description, /No file is written/);
  // The tool's description, the status words and the skill say the same three things in the same words.
  assert.match(RUN_PROPERTIES.dev.description, /runs it as a dev server that reloads on an edit; "image" makes it run its image as built; "auto" returns to what was found/);
  assert.match(said, /api: dev server \(/);
  const fell = describeDevSet("api", devRequest("api", "bun dev"), { ok: true, service: "api", fellBack: "bun dev did not come up healthy in 30 s, so api restarts on edit.", lines: ["error: script not found"], modes: { api: { mode: "restarts on edit", chosen: "The command given did not come up. A dev command can be given." } } });
  assert.equal(fell, "THE COMMAND DID NOT COME UP HEALTHY. bun dev did not come up healthy in 30 s, so api restarts on edit.\n  error: script not found\napi is now: restarts on edit. The command given did not come up. A dev command can be given.");
  assert.match(describeDevSet("api", devRequest("api", "image"), { ok: true, service: "api", modes: { api: { mode: "production image" } } }), /^api runs its image as built: no dev command\.\napi is now: production image\.$/);
  // Through the tool: ONE /dev request, nothing run, and the reply's modes in the structured result.
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-dev-")));
  mkdirSync(join(root, ".railway"), { recursive: true });
  writeFileSync(join(root, ".railway/railway.ts"), "export default {};\n");
  const asked: Array<{ route: string; body: unknown }> = [];
  const channel = { request: async (route: string, body: unknown) => (asked.push({ route, body }), route === "/dev" ? { ok: true, service: "api", modes: { api: { mode: "dev server", command: "bun --hot src/index.ts", chosen: "A dev command was given." } } } : {}) };
  const before = process.env.RAILWAY_MCP_WORKSPACE;
  delete process.env.RAILWAY_MCP_WORKSPACE;
  const server = await import("../../mcp/server.ts");
  server.setWorkspaceChannels(() => channel as never);
  try {
    const set = await server.callTool("railway_run", { cwd: root, target: "sandbox", service: "api", dev: "bun --hot src/index.ts" });
    assert.deepEqual(asked.filter(each => each.route === "/dev" || each.route === "/run"), [{ route: "/dev", body: { service: "api", command: "bun --hot src/index.ts" } }]);
    assert.match(set.content[0]!.text, /api's dev command is set: bun --hot src\/index\.ts\napi is now: dev server \(bun --hot src\/index\.ts\)\. A dev command was given\./);
    assert.deepEqual((set.structuredContent as { modes?: unknown }).modes, { api: { mode: "dev server", command: "bun --hot src/index.ts", chosen: "A dev command was given." } });
    const both = await server.callTool("railway_run", { cwd: root, target: "sandbox", service: "api", dev: "x", command: "ls" });
    assert.equal(both.isError, true);
    assert.match(both.content[0]!.text, /Give dev or command, not both/);
    const none = await server.callTool("railway_run", { cwd: root, target: "sandbox", dev: "x" });
    assert.match(none.content[0]!.text, /dev needs service/);
    assert.equal(asked.filter(each => each.route === "/dev").length, 1);
    // The argument is listed on the tool.
    const handlers = (server.createServer() as any)._requestHandlers as Map<string, (request: unknown, extra: unknown) => Promise<any>>;
    const run = (await handlers.get("tools/list")!({ method: "tools/list", params: {} }, {})).tools.find((tool: any) => tool.name === "railway_run");
    assert.equal(typeof run.inputSchema.properties.dev.description, "string");
  } finally {
    if (before !== undefined) process.env.RAILWAY_MCP_WORKSPACE = before;
    server.setWorkspaceChannels(undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a run on a generation made live with no build says what the dev loop said of it, and only when lastLive is about the generation the run was on", async () => {
  const { describeRun, liveSaid } = await import("../../mcp/workspace.ts");
  const lastLive = { generation: 7, kind: "sync", ms: 412, synced: { api: { how: "reload seen", confirmed: true, said: "the dev server's own reload was seen in its output after the write, and it is healthy" }, web: { how: "not confirmed", confirmed: false, said: "synced, reload not confirmed" } } };
  assert.equal(liveSaid(lastLive, 7), "api: the dev server's own reload was seen in its output after the write, and it is healthy; web: synced, reload not confirmed");
  assert.equal(liveSaid(lastLive, 8), "", "the last generation made live is not this one");
  assert.equal(liveSaid({ ...lastLive, kind: "build" }, 7), "");
  assert.equal(liveSaid(undefined, 7), "");
  assert.equal(liveSaid(lastLive, undefined), "");
  const where = { root: "/work/x", sandbox: { id: "4aa004c5-0000-0000-0000-000000000000" }, generation: 7, applied: 7 } as never;
  const edit = { where, ok: true, generation: 7 };
  const live = describeRun({ where, output: "ok", exitCode: 0, ranOn: 7, edit, lastLive } as never);
  assert.match(live, /exit 0, on generation 7 \(your edit made it; it was made live with no build: api: the dev server's own reload was seen/);
  assert.doesNotMatch(live, /the build was waited for|verified/);
  // Another generation's, or none: the words as they were.
  assert.match(describeRun({ where, output: "ok", exitCode: 0, ranOn: 7, edit, lastLive: { ...lastLive, generation: 6 } } as never), /\(your edit made it; the build was waited for\)/);
  assert.match(describeRun({ where, output: "ok", exitCode: 0, ranOn: 7, edit } as never), /\(your edit made it; the build was waited for\)/);
  // A run with no edit of its own, on a generation an earlier edit made live.
  assert.match(describeRun({ where, output: "ok", exitCode: 0, ranOn: 7, lastLive } as never), /exit 0, on generation 7 \(made live with no build: api: /);
  assert.match(describeRun({ where, output: "ok", exitCode: 0, ranOn: 7 } as never), /exit 0, on generation 7\.\n/);
});

test("the production gate in words: a check says the promotion as its own step and names the images, a failed promotion is NOT CHECKED in the daemon's sentence, status says where the production image stands, and the wait path says a no-build sync", async () => {
  const { describeProductionGate, describePromotion, describeRun, devRefusal, logsLead, productionGateOf, promotionFailure } = await import("../../mcp/workspace.ts");
  const promotion = { ok: true, ms: 8421, services: { api: { image: "rlocal-launchpad-api:g7", built: true }, web: { image: "rlocal-launchpad-web:g6", built: false } } };
  const said = describePromotion(promotion);
  assert.equal(said, "Before the probes, as the check's own step (8421 ms): api was put on its production image rlocal-launchpad-api:g7 (built now); web was put on its production image rlocal-launchpad-web:g6 (already built, reused). What passed is verified on those images, not on a dev server.");
  assert.equal(describePromotion(undefined), "", "nothing was in dev mode: no step to say");
  assert.equal(describePromotion({ ok: true, ms: 3, services: {} }), "");
  assert.equal(promotionFailure(promotion, { failures: [] }), undefined);
  // A promotion that failed: the daemon's sentence, its lines, and never "Wiring: 1 of 1 checks FAILED".
  const failedPromotion = { ok: false, ms: 5120, services: {}, service: "api", lines: ["error TS2304"] };
  const check = { passed: 0, failed: 1, failures: ["the production image of this generation could not be built or started (api): nothing was checked", "error TS2304: Cannot find name 'x'"] };
  const notChecked = promotionFailure(failedPromotion, check)!;
  assert.match(notChecked, /^NOT CHECKED: the production image of this generation could not be built or started \(api\): nothing was checked\nThat was the check's first step \(5120 ms\): a check runs on the production image, never on a dev server\./);
  assert.match(notChecked, /\n  error TS2304: Cannot find name 'x'\nFix it; the next check builds the production image again\.$/);
  assert.match(promotionFailure(failedPromotion, undefined)!, /NOT CHECKED: the production image of this generation could not be built or started \(api\): nothing was checked[\s\S]*\n  error TS2304\n/);
  // Through the daemon's check: the step leads what ran, structured carries it, and a failure is no verdict.
  const { daemonCheck } = await import("../../mcp/server.ts");
  const where = { root: "/work/x", sandbox: { id: "4aa004c5-0000-0000-0000-000000000000" }, generation: 7, applied: 7 };
  const passing = await daemonCheck({ request: async () => ({ where, output: "", exitCode: 0, ranOn: 7, check: { passed: 3, failed: 0 }, promotion }) } as never);
  assert.match(passing.said, /^Before the probes, as the check's own step \(8421 ms\)[^\n]*\nEvery probe was RUN NOW/);
  assert.deepEqual((passing.ran.structured as { promotion?: unknown }).promotion, promotion);
  assert.equal(passing.summary?.passed, 3);
  const failing = await daemonCheck({ request: async () => ({ where, output: "", check, promotion: failedPromotion }) } as never);
  assert.equal(failing.summary, undefined, "nothing was checked: there is no verdict to draw");
  assert.equal(failing.ran.isError, true);
  assert.match(failing.text, /NOT CHECKED: the production image of this generation could not be built or started \(api\)/);
  assert.doesNotMatch(failing.text, /Wiring: 1 of 1/);
  assert.equal(((failing.ran.structured as { promotion?: { ms?: number } }).promotion ?? {}).ms, 5120);
  // No promotion in the reply (today's daemon, or nothing in dev mode): the words as they were.
  const plain = await daemonCheck({ request: async () => ({ where, output: "", exitCode: 0, ranOn: 7, check: { passed: 3, failed: 0 } }) } as never);
  assert.match(plain.said, /^Every probe was RUN NOW/);
  assert.equal("promotion" in plain.ran.structured, false);
  // railway_run check=true says the same.
  assert.match(describeRun({ where, output: "ok", exitCode: 0, ranOn: 7, check: { passed: 3, failed: 0 }, promotion } as never), /Before the probes, as the check's own step \(8421 ms\)[^\n]*\nCheck: all 3 passed/);
  assert.match(describeRun({ where, output: "", check, promotion: failedPromotion } as never), /NOT CHECKED: the production image/);
  // Status: where the production image stands. Never a verdict.
  const gate = (production: object) => describeProductionGate(productionGateOf({ production }));
  assert.equal(gate({ generation: 7, live: 7, byItself: true, quietMs: 20000, why: "This machine has 4 CPUs, so it builds beside the dev servers.", builds: 2, superseded: 1 }), "Production image: built for generation 7, the one that is live. Built is not checked: railway_check runs on it.");
  assert.equal(gate({ generation: 5, live: 7, building: 7, byItself: true, quietMs: 20000, builds: 3, superseded: 1 }), "Production image: a build of generation 7 is in flight (the last one built is generation 5's); generation 7 is live.");
  assert.equal(gate({ generation: 5, live: 7, byItself: true, quietMs: 20000, why: "This machine has 4 CPUs, so it builds beside the dev servers.", builds: 3, superseded: 1 }), "Production image: not yet built for generation 7, which is live (the last one built is generation 5's). It is built by itself once edits have been quiet for 20 s. This machine has 4 CPUs, so it builds beside the dev servers.");
  // The 1-CPU rule: no build by itself; it waits for a check, and the daemon's sentence says why.
  assert.equal(gate({ live: 7, byItself: false, quietMs: 0, why: "This machine has 1 CPU, so a production build would starve the dev server: it is built when a check asks.", builds: 0, superseded: 0 }), "Production image: not built for generation 7, which is live. It waits for a check: railway_check builds it as its first step. This machine has 1 CPU, so a production build would starve the dev server: it is built when a check asks.");
  assert.match(gate({ generation: 5, live: 7, byItself: true, quietMs: 20000, builds: 3, superseded: 0, failed: { generation: 6, lines: ["error TS2304"] } }), /\nTHE PRODUCTION IMAGE OF GENERATION 6 FAILED TO BUILD[^\n]*\n  error TS2304$/);
  for (const each of [gate({ generation: 7, live: 7, byItself: true }), gate({ live: 7, byItself: false })]) assert.doesNotMatch(each, /verified/i);
  assert.equal(describeProductionGate(productionGateOf({ where: {} })), "", "a daemon without the gate says nothing");
  // The wait path: logs say a no-build sync as run does, only for the generation that is live.
  const lastLive = { generation: 7, kind: "sync", ms: 412, synced: { api: { said: "the dev server's own reload was seen in its output after the write, and it is healthy" } } };
  assert.match(logsLead({ where, lastLive } as never), /Every edit saved before this call is live: generation 7 was made live with no build \(api: the dev server's own reload was seen/);
  assert.match(logsLead({ where, lastLive: { ...lastLive, generation: 6 } } as never), /Every edit saved before this call was built and started first/);
  assert.match(logsLead({ where } as never), /Every edit saved before this call was built and started first/);
  // /dev not served: what to do next, in one sentence each.
  assert.match(devRefusal("The workspace daemon refused /dev (404): no such route"), /^The dev command was not set: this sandbox's daemon has no dev mode[^\n]*Start the slice again with railway_up[^\n]*$/);
  const locked = devRefusal("The workspace daemon for this directory answers, but it is sealed: it did not serve /dev, and nothing was read, changed or run. It is sealed for a fork or a save, and whoever sealed it lifts it when that ends: call again shortly.");
  assert.match(locked, /^The dev command was not set: the workspace is not open right now\. Call railway_status \(it waits and says when it is open\), then send the same railway_run dev= call again\.\nThe workspace daemon/);
  assert.equal(devRefusal("something else broke"), "something else broke");
});

test("an edit answers for its own generation: live per service from the daemon's one reply, a dev server's failure with its lines, a build said to be waited for with status; the last line says when no status call is needed", async () => {
  const { describeEdit, editOutcome } = await import("../../mcp/workspace.ts");
  const where = { root: "/work/x", sandbox: { id: "4aa004c5-0000-0000-0000-000000000000" }, generation: 7, applied: 7 } as never;
  const operations = [{ op: "replace" as const, path: "a.ts", old: "x", new: "y" }];
  const synced = { api: { how: "reload seen", confirmed: true, said: "the dev server's own reload was seen in its output after the write, and it is healthy", ms: 380 }, worker: { how: "restarted", confirmed: true, said: "restarted", ms: 910 }, web: { how: "served on request", confirmed: true, said: "served on request" } };
  const live = { where, ok: true, generation: 7, modes: { api: "dev server", worker: "restarts on edit", web: "dev server" }, lastLive: { generation: 7, kind: "sync", ms: 912, synced } };
  const all = editOutcome(live);
  assert.equal(all.state, "live");
  assert.equal(all.how, "Made live with no build: api: live, reload seen in 380 ms; worker: live, restarted in 910 ms; web: live, served on the next request (nothing to reload).");
  assert.equal(all.last, "Generation 7 is live in every service this edit touches: no railway_status call is needed. Request what you changed now; live is not verified, only railway_check verifies.");
  assert.deepEqual(all.live!.api, { how: "reload seen", confirmed: true, ms: 380, said: synced.api.said });
  assert.match(describeEdit(live, operations), /That is generation 7\. Made live with no build: api: live, reload seen in 380 ms/);
  // Not confirmed in the daemon's bound: said per service, and the last line does not send the agent to status.
  const unsure = editOutcome({ ...live, lastLive: { generation: 7, kind: "sync", ms: 5003, synced: { api: { how: "not confirmed", confirmed: false, said: "synced, reload not confirmed", ms: 5003 } } } });
  assert.equal(unsure.state, "unconfirmed");
  assert.equal(unsure.how, "Made live with no build: api: NOT CONFIRMED live in 5003 ms (the file may not be one the server loads).");
  assert.match(unsure.last, /^Not everything is confirmed live: request what you changed and read the answer/);
  assert.doesNotMatch(unsure.last, /no railway_status call is needed/);
  // A LATER generation's record is this edit's too (another edit arrived and one sync took both): live, and the last line names that generation.
  const later = editOutcome({ ...live, lastLive: { generation: 8, kind: "sync", ms: 500, synced: { api: synced.api } } });
  assert.equal(later.state, "live");
  assert.match(later.last, /^Generation 8 is live in every service this edit touches: no railway_status call is needed\./);
  // Stage 3's two ways: an install, and a pre-deploy run to its end (a migration answers in its own time, no reload waited for).
  const installed = editOutcome({ ...live, lastLive: { generation: 7, kind: "sync", ms: 9000, synced: { api: { how: "installed", confirmed: true, said: "dependencies installed in the dev container; the production image is rebuilt before a check", ms: 8800 } } } });
  assert.equal(installed.how, "Made live with no build: api: live, dependencies installed in its dev container and restarted in 8800 ms (the production image is rebuilt before a check).");
  // A lockfile the install left behind (the daemon's lockfileNotChanged) is in the edit's OWN text, and the last line does not hide it.
  const stale = editOutcome({ ...live, lastLive: { generation: 7, kind: "sync", ms: 3000, synced: { web: { how: "installed", confirmed: true, said: "dependencies installed in the dev container; the production image is rebuilt before a check. package-lock.json was not changed by this edit", ms: 2625, lockfileNotChanged: "package-lock.json" } } } });
  assert.equal(stale.how, "Made live with no build: web: live, dependencies installed in its dev container and restarted in 2625 ms (the production image is rebuilt before a check). package-lock.json was NOT changed by this edit: if the edit changed the dependencies, the production image's build, which installs from the lockfile as it is (frozen), will refuse it, as production's would. Update package-lock.json in the sandbox (railway_run where=\"workspace\", or railway_edit).");
  assert.match(stale.last, /no railway_status call is needed\. Before railway_check: update package-lock\.json \(web\) in the sandbox \(railway_run where="workspace", or railway_edit\), or the production image's build will refuse the dependencies as they now are\. Request what you changed now/);
  // On this machine the directory is the workspace: the lockfile is brought up to date there, and no sandbox is named.
  const here = editOutcome({ ...live, where: { root: "/work/x", generation: 7, applied: 7 }, lastLive: { generation: 7, kind: "sync", ms: 3000, synced: { web: { how: "installed", confirmed: true, ms: 2625, lockfileNotChanged: "package-lock.json" } } } } as never);
  assert.match(here.how, /Update package-lock\.json in this directory\.$/);
  assert.match(here.last, /update package-lock\.json \(web\) in this directory, or/);
  assert.doesNotMatch(here.how + here.last + stale.how + stale.last, /in the same tree/);
  assert.equal(stale.live!.web!.lockfileNotChanged, "package-lock.json");
  assert.doesNotMatch(installed.how + installed.last, /NOT changed by this edit|Before railway_check/, "nothing is said of a lockfile when the daemon did not say one was left");
  const migrated = editOutcome({ ...live, lastLive: { generation: 7, kind: "sync", ms: 700, synced: { api: { how: "pre-deploy run", confirmed: true, said: "pre-deploy run: migrations/0007_pins.sql", ms: 640 } } } });
  assert.deepEqual([migrated.state, migrated.how], ["live", "Made live with no build: api: pre-deploy run: migrations/0007_pins.sql, to its end in 640 ms (no reload to wait for)."]);
  // Still being made live at the reply's bound: said, and what waits for it.
  const slow = editOutcome({ where, ok: true, generation: 7, modes: { api: "dev server" }, timedOut: true });
  assert.equal(slow.state, "syncing");
  assert.match(slow.how, /It was STILL BEING MADE LIVE when this call's wait ran out\.$/);
  assert.equal(slow.last, "Not live yet when this call returned: railway_run and railway_check wait for it; one railway_status call waits for it too.");
  // `building: true` with nothing else: a build is in hand, and the call did not wait.
  assert.deepEqual([editOutcome({ where, ok: true, generation: 7, building: true }).state, editOutcome({ where, ok: true, generation: 7, building: true }).how], ["building", "A build is in hand for it: railway_run and railway_check wait for that build, so verify next."]);
  // The daemon's lastLive is of an OLDER generation: it is not this edit's, and nothing is claimed live.
  const other = editOutcome({ ...live, lastLive: { generation: 6, kind: "sync", ms: 1, synced } });
  assert.equal(other.state, "none");
  assert.equal(other.last, "");
  assert.doesNotMatch(other.how, /live,/);
  // A dev server that broke on the edit: saved, not live, its lines, and no status call.
  const broke = editOutcome({ where, ok: true, generation: 8, modes: { api: "dev server" }, buildFailed: { generation: 8, service: "api", lines: ["api's dev server failed after the edit: it exited 1", "SyntaxError: Unexpected token", "  at src/index.ts:12"] } });
  assert.equal(broke.state, "failed");
  assert.equal(broke.how, "THE EDIT IS SAVED BUT NOT LIVE: api's dev server failed after the edit: it exited 1\n  SyntaxError: Unexpected token\n    at src/index.ts:12");
  assert.match(broke.last, /the next edit clears it, and its result says whether it is live\. No railway_status call is needed for this\.$/);
  // A build was started: the call did not wait, and says what does.
  const building = editOutcome({ where, ok: true, generation: 9, rebuilds: ["web"], modes: { web: "production image" } });
  assert.equal(building.state, "building");
  assert.match(building.how, /web is rebuilt for it/);
  assert.equal(building.last, "", "the line that the generation is building, and what waits for it, ends the result as before");
  assert.equal(editOutcome({ where, ok: true, generation: 9, rebuilds: ["web"] }).state, "building", "a daemon without modes: a rebuild is a build");
  // No service touched, or a daemon that says nothing of this generation: the words as they were, and no last line.
  assert.deepEqual([editOutcome({ where, ok: true, generation: 9 }).state, editOutcome({ where, ok: true, generation: 9 }).how, editOutcome({ where, ok: true, generation: 9 }).last], ["none", "No service is built from these files, so nothing is rebuilt.", ""]);
  for (const each of [all, unsure, broke, building]) assert.doesNotMatch(`${each.how} ${each.last}`.replace("live is not verified, only railway_check verifies", ""), /verified/i);
  // Through the tool: ONE /edit request that asks for the confirmation, no second request, the structured result, and the line that ends it.
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { StandInDaemon } = await import("./daemon.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-confirms-")));
  mkdirSync(join(root, ".railway"), { recursive: true });
  mkdirSync(join(root, "svc"), { recursive: true });
  writeFileSync(join(root, ".railway/railway.ts"), "export default {};\n");
  writeFileSync(join(root, "svc/a.ts"), "one\ntwo\n");
  const daemon = new StandInDaemon({ "svc/a.ts": "one\ntwo\n" });
  const asked: Array<{ route: string; body: Record<string, unknown> }> = [];
  let answerWith: (reply: Record<string, unknown>) => Record<string, unknown> = reply => reply;
  const channel = {
    request: async (route: string, body: Record<string, unknown>) => {
      asked.push({ route, body });
      const reply = (await daemon.request(route, body)) as Record<string, unknown>;
      return route === "/edit" && reply.ok ? answerWith(reply) : reply;
    },
  };
  const before = process.env.RAILWAY_MCP_WORKSPACE;
  const skillBefore = process.env.RAILWAY_MCP_SKILL;
  delete process.env.RAILWAY_MCP_WORKSPACE;
  process.env.RAILWAY_MCP_SKILL = "0";
  const server = await import("../../mcp/server.ts");
  server.setWorkspaceChannels(() => channel as never);
  const edit = (old: string, to: string) => server.callTool("railway_edit", { cwd: root, target: "sandbox", edits: [{ path: "svc/a.ts", old, new: to, hash: hashOf(daemon.files.get("svc/a.ts")!) }] });
  try {
    answerWith = reply => ({ ...reply, modes: { api: "dev server" }, lastLive: { generation: reply.generation, kind: "sync", ms: 402, synced: { api: synced.api } } });
    const done = await edit("two", "TWO");
    assert.deepEqual(asked.map(each => each.route), ["/edit"], "one request: no /state, no /wait, no second exec");
    assert.equal(asked[0]!.body.wait, true, "the daemon's name for it: /edit waits for its own generation only when asked");
    assert.equal("confirm" in asked[0]!.body, false);
    const text = done.content[0]!.text;
    assert.match(text, /Made live with no build: api: live, reload seen in 380 ms\./);
    assert.match(text, /On this machine svc\/a\.ts is now OLD/, "the note about the local copy is still said");
    assert.doesNotMatch(text, /is building: the public addresses still answer/, "an edit confirmed live is not also called building");
    assert.match(text, /\nGeneration \d+ is live in every service this edit touches: no railway_status call is needed\. Request what you changed now; live is not verified, only railway_check verifies\.(\nBefore you go on: [^\n]*)?$/, "and it is the last line, after every note (only the once-a-session reminder to read the skill may follow)");
    const structured = done.structuredContent as { edit?: string; live?: Record<string, { how: string; confirmed: boolean; ms?: number }>; lastLive?: { generation?: number }; modes?: unknown };
    assert.equal(structured.edit, "live");
    assert.deepEqual([structured.live!.api!.how, structured.live!.api!.confirmed, structured.live!.api!.ms], ["reload seen", true, 380]);
    assert.equal(typeof structured.lastLive!.generation, "number");
    // A build: returns as before, with the line that says what waits for it.
    answerWith = reply => ({ ...reply, rebuilds: ["web"], modes: { web: "production image" } });
    const built = await edit("one", "ONE");
    assert.match(built.content[0]!.text, /web is rebuilt for it[^\n]*\n[\s\S]*\nGeneration \d+ is building: [^\n]*Ask through railway_run \(it waits for the build\) or wait with railway_status, then look\./);
    assert.doesNotMatch(built.content[0]!.text, /no railway_status call is needed/);
    assert.equal((built.structuredContent as { edit?: string }).edit, "building");
    // A dev server that broke: the edit is not an error (the file is saved), and the failure leads what is said of it.
    answerWith = reply => ({ ...reply, modes: { api: "dev server" }, buildFailed: { generation: reply.generation, service: "api", lines: ["api's dev server failed after the edit: it exited 1", "SyntaxError: Unexpected token"] } });
    const failed = await edit("ONE", "ONE!");
    assert.notEqual(failed.isError, true);
    assert.match(failed.content[0]!.text, /THE EDIT IS SAVED BUT NOT LIVE: api's dev server failed after the edit: it exited 1\n  SyntaxError: Unexpected token/);
    assert.equal((failed.structuredContent as { edit?: string }).edit, "failed");
    // Today's daemon (nothing about this generation): the result is as it was, with no last line about status.
    answerWith = reply => reply;
    const plain = await edit("TWO", "two");
    assert.doesNotMatch(plain.content[0]!.text, /railway_status call/);
    assert.equal("edit" in (plain.structuredContent as object), false);
    // railway_write answers the same way.
    answerWith = reply => ({ ...reply, modes: { api: "dev server" }, lastLive: { generation: reply.generation, kind: "sync", ms: 402, synced: { api: synced.api } } });
    const wrote = await server.callTool("railway_write", { cwd: root, target: "sandbox", files: [{ path: "svc/b.ts", content: "new\n" }] });
    assert.match(wrote.content[0]!.text, /no railway_status call is needed/);
  } finally {
    if (skillBefore === undefined) delete process.env.RAILWAY_MCP_SKILL;
    else process.env.RAILWAY_MCP_SKILL = skillBefore;
    if (before !== undefined) process.env.RAILWAY_MCP_WORKSPACE = before;
    server.setWorkspaceChannels(undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("status shows what detection found per service (launch's answer, the declared start, each candidate with why a rejected one was given up), and a status that waited carries the last-live record read AFTER the wait", async () => {
  const { describeDev, describeFound, devOf, lastLiveLine } = await import("../../mcp/workspace.ts");
  const found = {
    launch: { name: "api", dir: "apps/api", framework: "hono", language: "typescript", packageManager: "bun", install: "bun install", start: "bun src/index.ts", dev: "bun --hot src/index.ts", detectedBy: ["package.json", "bun.lock"], env: ["DATABASE_URL"] },
    start: "bun src/index.ts",
    candidates: [
      { command: "bun --hot src/index.ts", rule: "launch's dev command", by: "launch", reload: "watches", chosen: true },
      { command: "bun --watch src/index.ts", rule: "the start command, watched", by: "ours", reload: "watches" },
      { command: "bun run dev", rule: "tried before", by: "request", reload: "none", rejected: { why: "not healthy in 30 s", at: "2026-12-06T23:41:07.000Z", exitCode: 1, lines: ["error: script not found \"dev\"", "exit 1"] } },
    ],
  };
  assert.deepEqual(describeFound(found), [
    "    launch found in apps/api: framework hono; language typescript; packageManager bun; install bun install; start bun src/index.ts; dev bun --hot src/index.ts (detected by package.json, bun.lock).",
    "    declared start command: bun src/index.ts",
    "    candidate 1 (CHOSEN): bun --hot src/index.ts (launch's dev command; by launch; reload: watches).",
    "    candidate 2: bun --watch src/index.ts (the start command, watched; by ours; reload: watches).",
    "    candidate 3: bun run dev (tried before; by request; reload: none). REJECTED: not healthy in 30 s (exit 1)",
    '      error: script not found "dev"',
    "      exit 1",
  ]);
  // launch gave nothing: its sentence, as given. No `found` at all (a daemon before it): no lines.
  assert.deepEqual(describeFound({ launchSaid: "launch is not installed in this sandbox.", candidates: [] }), ["    launch: launch is not installed in this sandbox."]);
  assert.deepEqual(describeFound(undefined), []);
  // In the status block, under the service it is about; env names are not shown here (they are in the service's variables).
  const said = describeDev(devOf({ modes: { api: { mode: "dev server", command: "bun --hot src/index.ts", chosen: "launch's dev command (launch).", found } } }));
  assert.match(said, /  api: dev server \(bun --hot src\/index\.ts\)\. launch's dev command \(launch\)\.\n    launch found in apps\/api: /);
  assert.doesNotMatch(said, /DATABASE_URL/);
  // The /dev reply's own top-level row (no `modes`): the same words, and what was found with why the command asked for was given up.
  const { describeDevSet, devRequest } = await import("../../mcp/workspace.ts");
  assert.equal(describeDevSet("api", devRequest("api", "bun run dev"), { ok: true, service: "api", fellBack: "bun run dev did not come up healthy in 30 s, so api restarts on edit.", mode: "restarts on edit", command: "bun src/index.ts", chosen: "The start command, restarted (rlocal's rule).", found: { start: "bun src/index.ts", candidates: [found.candidates[2]] } }), [
    "THE COMMAND DID NOT COME UP HEALTHY. bun run dev did not come up healthy in 30 s, so api restarts on edit.",
    "api is now: restarts on edit (bun src/index.ts). The start command, restarted (rlocal's rule).",
    "    declared start command: bun src/index.ts",
    "    candidate 1: bun run dev (tried before; by request; reload: none). REJECTED: not healthy in 30 s (exit 1)",
    '      error: script not found "dev"',
    "      exit 1",
  ].join("\n"));
  // A status that waited: what it said of the last edit made live is replaced by the record read after the wait.
  const { withFreshLastLive } = await import("../../mcp/server.ts");
  const old = { generation: 6, kind: "sync", ms: 300, synced: { api: { said: "the dev server's own reload was seen in its output after the write, and it is healthy" } } };
  const fresh = { generation: 7, kind: "sync", ms: 410, synced: { api: { said: "restarted" } } };
  const result = { content: [{ type: "text" as const, text: `READY\n${lastLiveLine(old)}\nmore` }], structuredContent: { lastLive: old } };
  const after = withFreshLastLive(result as never, fresh);
  assert.equal(after.content[0]!.text, `READY\nThe last edit (generation 7) was made live with no build in 410 ms: api: restarted.\nmore`);
  assert.deepEqual((after.structuredContent as { lastLive?: unknown }).lastLive, fresh);
  // None before (the first edit): the fresh one is added. Not newer, or none: unchanged.
  const first = withFreshLastLive({ content: [{ type: "text" as const, text: "READY" }], structuredContent: {} } as never, fresh);
  assert.equal(first.content[0]!.text, "READY\nThe last edit (generation 7) was made live with no build in 410 ms: api: restarted.");
  assert.equal(withFreshLastLive(result as never, old), result);
  assert.equal(withFreshLastLive(result as never, undefined), result);
});

test("loop faults: a request to localhost that did not get there from a service's container is made again from the sandbox itself, in the three forms a small model tried; a refusal's own line carries the first line of why, whole, and what to do; a service the start says crashed never reads Queued", async () => {
  const { describeRun, localRequestOf, requestFromWorkspace, runTool, daemonFailure, whyOf, RUN_PROPERTIES } = await import("../../mcp/workspace.ts");
  const where = { sandbox: { id: "63ea9248-0000-4000-8000-000000000000", name: "launchpad-c616" }, branch: "launchpad-c616", head: "abc", generation: 1, applied: 1, building: false } as never;
  // The three forms of the debug loop (test/reports/loop-debug.json): curl, node's fetch, node's http module.
  const curl = 'curl -s "http://localhost:3000/u/quiet_fern"';
  const fetched = `node -e "fetch('http://localhost:3000/u/quiet_fern').then(r => r.text()).then(console.log).catch(e => console.log(e.message))"`;
  const viaHttp = `node -e "\nconst http = require('http');\nhttp.get({ hostname: 'localhost', port: 3000, path: '/u/quiet_fern' }, res => { res.on('data', d => process.stdout.write(d)); }).on('error', e => console.log(e.message));"`;
  assert.deepEqual([curl, fetched, viaHttp].map(localRequestOf), [{ tool: "curl", path: "/u/quiet_fern", plain: true }, { tool: "node", path: "/u/quiet_fern", plain: true }, { tool: "node", path: "/u/quiet_fern", plain: true }]);
  // Not one: a database client, a request somewhere else, a word in a string.
  assert.deepEqual(["psql -U postgres -d railway -c 'select 1'", "curl -s https://example.com/x", "echo localhost", "node -e \"console.log('http://localhost:3000')\""].map(localRequestOf), [undefined, undefined, undefined, undefined]);
  // A POST made with node is one, but not one curl can repeat as it stands.
  assert.equal(localRequestOf(`node -e "fetch('http://127.0.0.1:3000/api/pins', { method: 'POST', body: '{}' })"`)!.plain, false);
  const address = "http://api.localhost:8101";
  // curl keeps everything it was given; the others become one curl GET.
  assert.equal(requestFromWorkspace('curl -s -X POST -d \'{"a":1}\' "http://localhost:3000/api/pins"', address), 'curl -s -X POST -d \'{"a":1}\' "http://api.localhost:8101/api/pins"');
  assert.deepEqual([curl, fetched, viaHttp].map(command => requestFromWorkspace(command, address)), ['curl -s "http://api.localhost:8101/u/quiet_fern"', 'curl -s -i "http://api.localhost:8101/u/quiet_fern"', 'curl -s -i "http://api.localhost:8101/u/quiet_fern"']);
  // Through the tool: what each printed in the api container that day, then the same request made from the sandbox itself.
  const printed: Record<string, string> = { [curl]: "sh: 1: curl: not found", [fetched]: "fetch failed", [viaHttp]: "connect ECONNREFUSED 127.0.0.1:3000" };
  for (const command of [curl, fetched, viaHttp]) {
    const asked: Array<Record<string, unknown>> = [];
    const channel = { request: async (_route: string, body: Record<string, unknown>) => (asked.push(body), (body.in as { workspace?: boolean }).workspace ? { where, exitCode: 0, ranOn: 1, output: "HTTP/1.1 500 Internal Server Error\n\nSomething went wrong on our side." } : { where, exitCode: 0, ranOn: 1, output: printed[command] }) } as never;
    let read = 0;
    const answer = await runTool({ service: "api", command }, channel, new Map() as never, undefined, () => (read += 1, [{ service: "api", url: address }, { service: "web", url: "http://web.localhost:8101" }]));
    const instead = requestFromWorkspace(command, address)!;
    assert.deepEqual(asked.map(body => [body.command, body.in]), [[command, { service: "api" }], [instead, { workspace: true }]], command);
    assert.equal(read, 1);
    const lines = answer.text.split("\n");
    assert.equal(lines[1], "exit 0, on generation 1.");
    assert.equal(lines[2], printed[command]);
    assert.equal(lines[3], `THAT REQUEST WAS MADE INSIDE api's CONTAINER AND DID NOT GET THERE (its image may have no curl, and nothing may answer on that port inside it). The same request was made from the sandbox itself, where curl is, at api's in-VM address (http://api.localhost:8101). To ask again: railway_run where="workspace" command=${JSON.stringify(instead)}`);
    assert.deepEqual(lines.slice(4), ["exit 0.", "HTTP/1.1 500 Internal Server Error", "", "Something went wrong on our side."]);
    assert.deepEqual((answer.structured as { requestInstead?: unknown }).requestInstead, { where: "workspace", command: instead, address, exitCode: 0 });
    assert.equal(answer.isError, undefined);
  }
  // A request that got there is left alone, and the project is not read for it; so is one in a service the router does not route to, and one made from the workspace.
  {
    const asked: unknown[] = [];
    let read = 0;
    const channel = { request: async (_route: string, body: Record<string, unknown>) => (asked.push(body), { where, exitCode: 0, ranOn: 1, output: body.command === curl ? '{"handle":"quiet_fern"}' : "sh: 1: curl: not found" }) } as never;
    const addresses = () => (read += 1, [{ service: "api", url: address }]);
    assert.doesNotMatch((await runTool({ service: "api", command: curl }, channel, new Map() as never, undefined, addresses)).text, /THAT REQUEST/);
    assert.equal(read, 0);
    assert.doesNotMatch((await runTool({ service: "worker", command: 'curl -s "http://localhost:9000/x"' }, channel, new Map() as never, undefined, addresses)).text, /THAT REQUEST/);
    assert.doesNotMatch((await runTool({ where: "workspace", command: 'curl -s "http://localhost:9000/x"' }, channel, new Map() as never, undefined, addresses)).text, /THAT REQUEST/);
    assert.equal(asked.length, 3, "nothing was run a second time");
    // One that curl cannot repeat as it stands is given, not run.
    const post = `node -e "fetch('http://localhost:3000/api/pins', { method: 'POST', body: '{}' }).catch(e => console.log(e.message))"`;
    const failing = { request: async (_route: string, body: Record<string, unknown>) => (asked.push(body), { where, exitCode: 0, ranOn: 1, output: "fetch failed" }) } as never;
    const given = await runTool({ service: "api", command: post }, failing, new Map() as never, undefined, addresses);
    assert.equal(asked.length, 4);
    assert.match(given.text, /Make it from the sandbox itself, where curl is, at api's in-VM address \(http:\/\/api\.localhost:8101\): railway_run where="workspace" command="curl -s -i \\"http:\/\/api\.localhost:8101\/api\/pins\\"" \(add the method, headers and body your request had: -X, -H, -d\)$/);
  }
  assert.match(RUN_PROPERTIES.where.description, /a curl, wget or node fetch to localhost that does not get there from a service is made again for you from the sandbox itself, at the service's in-VM address, and the result gives that command\.$/);

  // The refusal: the line that begins NOT RUN carries what failed, the first line of why (whole, however long) and what to do.
  const long = `ERROR:  column "pinned_post_id" of relation "users" already exists ${"x".repeat(300)}`;
  const predeploy = describeRun({ where, output: "", buildFailed: { generation: 2, service: "api", lines: ["api's pre-deploy command failed on this edit", "$ bun run src/migrate.ts", "applying 003_fix_duplicate_handles.sql", long, "error: script \"migrate\" exited with code 1"] } } as never).split("\n");
  assert.equal(predeploy[1], `NOT RUN: api's pre-deploy command failed on this edit: ${long}. Generation 2 is not running, so nothing was checked or run on it (a command with no check still runs, in the workspace or in a service that is running, against what ran before the failed edit): fix it with railway_edit (the file it ran, or what it needs) and run this again.`);
  // The daemon's barrier as it is now: a command runs beside a failed generation, with the daemon's line first; one in a service that is itself not running is refused in the daemon's words.
  const failure = ["api's pre-deploy command failed on this edit", "applying 003.sql", long];
  const beside = describeRun({ where, exitCode: 0, ranOn: 35, output: " ?column? \n----------\n       42", ranBesideFailure: { generation: 36, service: "api", lines: failure, said: "Generation 36 failed in api: this command ran against what was running before the failed edit (generation 35)." } } as never).split("\n");
  assert.equal(beside[1], `Generation 36 failed in api: this command ran against what was running before the failed edit (generation 35). Why it failed: ${long}. Fix it with railway_edit; a check is refused until it is.`);
  assert.equal(beside[2], "exit 0, on generation 35.");
  assert.equal(beside[5], "       42");
  const stopped = "Nothing was run: api is not running (its container is exited, exit 1), and generation 36 failed in api. Fix the edit and it is started again; its output is in its logs. A command in a service that is running, or in the workspace, still runs.";
  const refused = describeRun({ where, output: "", buildFailed: { generation: 36, service: "api", lines: failure }, notRunning: { service: "api", said: stopped } } as never).split("\n");
  assert.equal(refused[1], `NOT RUN: api's pre-deploy command failed on this edit: ${long}. ${stopped} Fix it with railway_edit (the file it ran, or what it needs) and run this again.`);
  assert.doesNotMatch(refused.join("\n") + beside.join("\n"), /no command runs, in any service/);
  {
    const ran = await runTool({ service: "db", command: "psql -c 'select 42'" }, { request: async () => ({ where, exitCode: 0, ranOn: 35, output: "42", ranBesideFailure: { generation: 36, service: "api", lines: failure, said: "Generation 36 failed in api: this command ran against what was running before the failed edit (generation 35)." } }) } as never, new Map() as never);
    assert.equal(ran.isError, undefined, "it ran: not an error");
    assert.deepEqual((ran.structured as { ranBesideFailure?: unknown; exitCode?: number }).ranBesideFailure, { generation: 36, service: "api" });
    const not = await runTool({ service: "api", command: "bun test" }, { request: async () => ({ where, output: "", buildFailed: { generation: 36, service: "api", lines: failure }, notRunning: { service: "api", said: stopped } }) } as never, new Map() as never);
    assert.deepEqual([not.isError, (not.structured as { notRunning?: unknown }).notRunning], [true, "api"]);
  }
  assert.equal(predeploy[2], "This is the pre-deploy command failing, not your command:");
  assert.equal(daemonFailure({ lines: ["api's pre-deploy command failed on this edit", "x"] }), "api's pre-deploy command failed on this edit");
  assert.equal(daemonFailure({ lines: ["src/index.ts(2,1): error TS1128"] }), undefined);
  const build = describeRun({ where, output: "", buildFailed: { generation: 4, service: "api", lines: ["#12 building", "src/index.ts(2,1): error TS1128: Declaration or statement expected.", "exit code: 2"] } } as never).split("\n");
  assert.equal(build[1], "NOT RUN: generation 4 failed to build (api): src/index.ts(2,1): error TS1128: Declaration or statement expected. There is no running code for it, so nothing was checked or run on it (a command with no check still runs, in the workspace or in a service that is running, against what ran before the failed edit): fix the code with railway_edit and run this again.");
  assert.equal(build.at(-1), "Fix it with railway_edit; the next run waits for the new build.");
  assert.deepEqual([whyOf(["a", "b"]), whyOf([]), whyOf(["ok", "fatal: bad", "later"])], ["b", "", "fatal: bad"]);

  // A file no running service loads (the daemon's seventh way, "not loaded"): its sentence as given, never "NOT CONFIRMED", and no status call asked for.
  const { editOutcome } = await import("../../mcp/workspace.ts");
  const notLoaded = { how: "not loaded", confirmed: false, said: "not loaded: no running service loads NOTES.md (not a file api's runtime imports, and no source file of api names it); nothing was waited for or restarted", ms: 3 };
  const docs = editOutcome({ where, ok: true, generation: 5, lastLive: { generation: 5, kind: "sync", ms: 4, synced: { api: notLoaded } } } as never);
  assert.deepEqual([docs.state, docs.how, docs.last], ["live", `Saved; nothing had to reload: api: ${notLoaded.said}.`, "No running service loads what this edit changed, so there is nothing to request and no railway_status call is needed."]);
  const mixed = editOutcome({ where, ok: true, generation: 5, lastLive: { generation: 5, kind: "sync", ms: 300, synced: { api: notLoaded, web: { how: "reload seen", confirmed: true, ms: 280 } } } } as never);
  assert.deepEqual([mixed.state, mixed.how], ["live", `Made live with no build: api: ${notLoaded.said}; web: live, reload seen in 280 ms.`]);
  assert.doesNotMatch(docs.how + mixed.how, /NOT CONFIRMED/);

  // The row: the start says api failed in deploy, and its container is up for a moment between two tries. Not "Queued".
  const { buildCanvas } = await import("../../mcp/model.ts");
  const { containersFor, demoPlan, job } = await import("./fixtures.ts");
  const { plan, evaluated } = demoPlan();
  const canvas = buildCanvas({ tool: "railway_up", plan, project: evaluated.project, cwd: plan.root, containers: containersFor(plan, { api: { health: "starting" } }), job: job("failed", { step: "failed", built: ["api"], started: ["db", "cache", "uploads"], predeploys: { api: { ok: true, detail: "bun run src/migrate.ts", ms: 900 } }, failedService: "api", failedStage: "deploy", error: "api: Exited 1" } as never) });
  const api = canvas.nodes.find(node => node.name === "api")!;
  assert.deepEqual([canvas.failure!.service, canvas.failure!.stage, canvas.failure!.title, canvas.failure!.reason], ["api", "deploy", "api crashed", "Exited 1"]);
  assert.deepEqual([api.state, api.status], ["starting", { label: "Crashed", tone: "danger" }]);
});

test("a view is answered from the last look and never waits for one in a busy sandbox; an old first result is shown as a snapshot 'as of' its time and asked again at once; status says what the daemon is doing for a service while an edit is made live", async () => {
  // A view with something to answer from is answered from it at once and never waits for a look in the sandbox (a busy
  // sandbox took longer than the view's 25 s for one answer; and in real threads each refresh waited 2.4 to 6.5 s for
  // an exec once the start had ended). The look is started beside it. With nothing read there yet, the look is waited for.
  const server = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(server, /const keptLook = \(\) => remote\.snapshot\(\{[^\n]*kept: true, resting \}\);/);
  assert.match(server, /const hasKept = Boolean\(remote\.boxOf\(site, fork\) && remote\.lookedAt\(remote\.boxOf\(site, fork\)!\)\);/);
  assert.match(server, /const looked = input\.view \? \{ seen: hasKept \? await keptLook\(\) : await look\(\), limit: false, looks: 0 \}/);
  assert.doesNotMatch(server, /viewLook/);
  assert.match(server, /const alone = workspace \|\| name === "railway_status" \|\| name === "railway_sweep" \|\|/);
  const remoteSource = readFileSync(new URL("../../mcp/remote.ts", import.meta.url), "utf8");
  assert.match(remoteSource, /containersIn\(site, box, input\.kept \? \{\} : \{ fresh:/);
  assert.match(remoteSource, /const mounted = input\.kept \? mountedCache\.get\(box\.id\)\?\.mounted : await mountedIn\(site, box\);/);
  // The view: a result from the host older than 30 s is a snapshot, titled so with its time, and the server is asked again at once whatever its phase.
  const app = readFileSync(new URL("../../mcp/app/canvas.html", import.meta.url), "utf8");
  assert.match(app, /const OLD_RESULT_MS = 30000;/);
  assert.match(app, /const old = source === "host" && Boolean\(data\.capturedAt\) && Date\.now\(\) - Date\.parse\(data\.capturedAt\) > OLD_RESULT_MS;\n    S\.stale = old;/);
  assert.match(app, /if \(old && S\.caps\.serverTools && \(S\.family === "up" \|\| S\.family === "show" \|\| S\.family === "forks"\)\) \{\n      clearTimeout\(S\.pollTimer\);\n      refresh\(false\)\.then\(ok => \{ if \(!ok\) schedulePoll\(\); \}\);/);
  assert.equal(app.split('{ title: "Snapshot", sub: `${document.body.dataset.asOf ? "as of" : "from"} ${timeOf(data.capturedAt)}` }').length - 1, 2);
  // Status: what the daemon is doing for a service while an edit is being made live there.
  const { describeDev, devOf } = await import("../../mcp/workspace.ts");
  const said = describeDev(devOf({ modes: { api: { mode: "dev server", command: "bun --hot src/index.ts", doing: { what: "installing dependencies in the dev container", since: "2026-12-07T06:01:09.000Z" } }, web: { mode: "restarts on edit" } } }));
  assert.match(said, /  api: dev server \(bun --hot src\/index\.ts\)\.\n    RIGHT NOW: installing dependencies in the dev container \(since 06:01:09 UTC\)\. An edit is being made live here: railway_run and railway_check wait for it\.\n  web: restarts on edit\.$/);
});


// ---- one exchange, carrying everything (docs/speed/loop.md, bring-up items 2, 3 and 5) ----

test("the daemon's reply to a check carries the caller's look (run after the verdict), the repository's facts with the check's standing, how long what runs had been unchanged, and what the check took; /state gives the look and the facts when asked, and nothing more when not", async () => {
  const { WorkspaceCore, runLook, lookNamed } = await import("../../src/workspace-server.ts");
  const { LOOKS, LOOK_PS, LOOK_MOUNTED } = await import("../../src/docker.ts");
  const remote = await import("../../mcp/remote.ts");
  const fanout = await import("../../mcp/fanout.ts");
  // One source for the look's text: what the daemon runs by name is what the server's exec asks, to the byte.
  assert.deepEqual(Object.keys(LOOKS), ["containers"]);
  assert.equal(remote.LOOK_COMMAND, LOOKS.containers);
  assert.equal(remote.LOOK_NAME, "containers");
  assert.deepEqual([fanout.PS_COMMAND, fanout.MOUNTED_COMMAND], [LOOK_PS, LOOK_MOUNTED]);
  assert.match((await lookNamed("nope", ".")).error ?? "", /^no look is named "nope"/);
  const { scratchDir } = await import("../temp.ts");
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = scratchDir("rlocal-root-");
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
  writeFileSync(join(root, "a.txt"), "one\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "one");
  const order: string[] = [];
  const core = new WorkspaceCore({ root, stateDir: scratchDir("rlocal-state-"), quietMs: 20, build: async () => ({ ok: true }), check: async () => (order.push("check"), writeFileSync(join(root, ".checked"), ""), { passed: 2, failed: 0, results: [{ group: "Health", ok: true, subject: "api", what: "answers", target: "http://api:3000/health", detail: "200", ms: 41 }] }) }).start();
  try {
    type Reply = { look?: { output: string; exitCode?: number; ms: number; error?: string }; git?: { head?: string; tree?: string; branch?: string; uncommitted?: unknown[]; verified?: unknown; lastCheckFailed?: unknown }; unchangedMs?: number; checkMs?: number; check?: { passed: number; ms?: number; results?: Array<{ ms?: number }> } };
    // The look is asked for by NAME and the command is the daemon's own (src/docker.ts LOOKS), run after the check ended.
    // Docker need not be here: the command's markers are echoed whatever docker says, and that it ran to its end is what is read.
    const reply = (await core.handle("/run", { check: true, look: "containers" })).reply as Reply;
    assert.deepEqual([reply.check?.passed, reply.look?.error], [2, undefined]);
    assert.ok(reply.look!.output.includes("__ps_done") && reply.look!.output.trimEnd().endsWith("__mounted_done"));
    assert.deepEqual(order, ["check"]);
    // The repository's facts, as /git gives them, in the same reply.
    const facts = (await core.handle("/git", {})).reply as NonNullable<Reply["git"]>;
    assert.ok(reply.git?.head && reply.git.head === facts.head && reply.git.tree === facts.tree && reply.git.branch === "main");
    assert.deepEqual(Object.keys(reply.git!).filter(key => key === "verified" || key === "lastCheckFailed"), Object.keys(facts).filter(key => key === "verified" || key === "lastCheckFailed"), "with the check's standing, the same as /git says after it");
    // A duration, and the check's own time; a row's ms is passed through.
    assert.ok(typeof reply.unchangedMs === "number" && reply.unchangedMs >= 0);
    assert.ok(typeof reply.checkMs === "number" && reply.checkMs >= 0);
    assert.equal("ms" in reply.check!, false, "the check's own answer is as it was: what is recorded has no timing in it");
    assert.equal(reply.check?.results?.[0]?.ms, 41);
    // Not asked for, not sent; a command without a check carries neither.
    const plain = (await core.handle("/run", { check: true, again: true })).reply as Reply;
    assert.equal(plain.look, undefined);
    assert.ok(plain.git?.head);
    const command = (await core.handle("/run", { command: "true", look: "containers" })).reply as Reply;
    assert.deepEqual([command.look, command.git, command.unchangedMs], [undefined, undefined, undefined]);
    // /state: the same two, only when asked.
    const state = (await core.handle("/state", { look: "containers", git: true })).reply as Reply & { where?: unknown };
    assert.ok(state.where);
    assert.ok(state.look?.output.includes("__ps_done") && state.look.output.trimEnd().endsWith("__mounted_done") && !state.look.error);
    assert.equal(state.git?.head, facts.head);
    // A caller's command is never run: /state is a read, served while sealed, and is not a second /run. Anything that
    // is not the name of one of the daemon's looks is refused in words, on /state and on a check alike, and nothing runs.
    const marker = join(root, "ran-by-a-look");
    for (const sent of [`touch ${marker}`, `containers; touch ${marker}`, "toString", "__proto__", "", 7, { name: "containers" }, ["containers"]]) {
      const refused = (await core.handle("/state", { look: sent })).reply as Reply & { where?: unknown; lock?: unknown };
      assert.match(refused.look?.error ?? "", /^no look is named .*: this daemon takes containers\. Nothing was run$/, JSON.stringify(sent));
      assert.deepEqual([refused.look?.output, refused.look?.ms, Boolean(refused.where)], ["", 0, true], "the state itself is still answered");
    }
    const refusedCheck = (await core.handle("/run", { check: true, again: true, look: `touch ${marker}` })).reply as Reply;
    assert.match(refusedCheck.look?.error ?? "", /^no look is named /);
    assert.equal(refusedCheck.check?.passed, 2, "the check is answered all the same");
    assert.equal(existsSync(marker), false);
    const bare = (await core.handle("/state", {})).reply as Reply;
    assert.deepEqual([bare.look, bare.git], [undefined, undefined]);
  } finally {
    core.close();
  }
  // A look never throws and never outlives its bound: it says so, and the caller asks another way.
  const slow = await runLook("echo begun; sleep 5", root, 150);
  assert.match(slow.error ?? "", /did not end/);
  assert.ok(slow.ms < 3000);
  assert.equal((await runLook("exit 3", root)).exitCode, 3);
  const source = readFileSync(new URL("../../src/workspace-server.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source.slice(source.indexOf("export function runLook"), source.indexOf("export function runLook") + 1600), /spawnSync/, "the daemon's loop is never held for a look");
});

test("a check stamps each probe's row with when its answer was in (ms from the check's start), and the daemon's rows keep it: the probes' time can be split before anything is optimised", async () => {
  const { checkRows } = await import("../../src/check.ts");
  const row = { group: "Reference", ok: true, subject: "api", what: "DATABASE_URL", target: "postgres:5432", detail: "connects" };
  assert.deepEqual(checkRows([{ ...row, ms: 1840 }, row])[0], { ...row, ms: 1840 });
  assert.equal("ms" in checkRows([row])[0]!, false);
  const source = readFileSync(new URL("../../src/check.ts", import.meta.url), "utf8");
  assert.match(source, /const stamped = jobs\.map\(job => job\.then\(answer => \{\n    const ms = Math\.round\(performance\.now\(\) - began\);/);
  assert.match(source, /const results = \(await Promise\.all\(stamped\)\)\.flat\(\) as CheckResult\[\];/);
});

test("a check is ONE exchange with the daemon: no /wait before it, the look and the record in its reply; a failed generation is NOT CHECKED in the same words as before; a daemon from before this is asked as before", async () => {
  const server = await import("../../mcp/server.ts");
  const { LOOK_NAME } = await import("../../mcp/remote.ts");
  const { changesFrom, changesGiven } = await import("../../mcp/changes.ts");
  const where = { sandbox: { id: "4aa004c5-b4df-44a2-8b7a-9afeac89ec7d", name: "pinned-posts" }, branch: "pinned-posts", generation: 7, applied: 7 };
  const sent: Array<{ route: string; body: Record<string, unknown>; timeoutMs?: number }> = [];
  const git = { branch: "pinned-posts", head: "a".repeat(40), tree: "b".repeat(40), commits: [], uncommitted: [], verified: { at: "2026-12-06T10:11:12.000Z", generation: 7, head: "a".repeat(40), tree: "b".repeat(40) } };
  const channel = (reply: Record<string, unknown>) => ({ request: async (route: string, body: Record<string, unknown>, options?: { timeoutMs?: number }) => (sent.push({ route, body, ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) }), reply) });
  const full = await server.daemonCheck(channel({ where, output: "", ranOn: 7, check: { passed: 3, failed: 0 }, look: { output: "x\n__ps_done\n__mounted_done\n", exitCode: 0, ms: 80 }, git, unchangedMs: 60_000, lastLive: { generation: 7, kind: "sync", synced: { api: { said: "hot reload" } } } }) as never, false, { look: true });
  assert.deepEqual(sent.map(each => each.route), ["/run"]);
  assert.equal(sent[0]!.body.look, LOOK_NAME, "a name, never a command");
  assert.ok(sent[0]!.timeoutMs! >= 15 * 60_000 + 600_000, "the request waits out a build itself, as /wait did before it");
  assert.deepEqual([full.on, full.look, full.unchangedMs, full.buildFailed], [7, "x\n__ps_done\n__mounted_done\n", 60_000, undefined]);
  assert.equal(changesFrom({ ...full.git, where: full.where }).head, "a".repeat(40));
  assert.match(server.checkLead(full.where, full.on, full.lastLive), /^In sandbox pinned-posts .* The check below ran on generation 7, which was made live with no build \(api: hot reload\)\.$/);
  assert.match(server.checkLead(full.where, full.on, undefined), / The check below ran on generation 7\.$/);
  // Where the daemon's time went is on the result: the whole check, and each probe's answer from the check's start.
  const { probeTiming } = await import("../../mcp/workspace.ts");
  const row = { group: "Reference", subject: "api", what: "DATABASE_URL", target: "postgres:5432", ok: true, detail: "connects" };
  const timed = await server.daemonCheck(channel({ where, output: "", ranOn: 7, checkMs: 6400, check: { passed: 2, failed: 0, results: [{ ...row, ms: 5100 }, { ...row, group: "Health", what: "answers", ms: 900 }] } }) as never);
  assert.deepEqual(timed.ran.structured.timing, { checkMs: 6400, probes: [{ group: "Reference", subject: "api", what: "DATABASE_URL", ms: 5100 }, { group: "Health", subject: "api", what: "answers", ms: 900 }] });
  assert.equal(probeTiming({ passed: 2, failed: 0, fromRecord: true, results: [{ ...row, ms: 5100 }] }, undefined), undefined, "an answer from the record ran no probe now");
  assert.equal(probeTiming({ passed: 2, failed: 0, results: [row] }, undefined), undefined, "a daemon from before this");
  assert.equal("timing" in full.ran.structured, false);
  // A command in a service none of whose containers runs, with no failed generation on record: NOT RUN, in the daemon's own sentence.
  const { describeRun } = await import("../../mcp/workspace.ts");
  const alone = "Nothing was run: no container of api is running (launchpad-api-1 is exited, exit 1). Its containers are started by the next edit to the service's own files (its dev server does not answer, so they are restarted) or by the next apply (rlocal up, or an edit that is built). Its last output is in its logs. A command in a service that is running, or in the workspace, still runs.";
  assert.equal(describeRun({ where, output: "", notRunning: { service: "api", said: alone } } as never).split("\n")[1], `NOT RUN: api is not running. ${alone}`);
  // Not asked for a look (a sandbox this checkout has no picture of): none is sent for.
  sent.length = 0;
  await server.daemonCheck(channel({ where, output: "", check: { passed: 3, failed: 0 } }) as never);
  assert.equal("look" in sent[0]!.body, false);
  // A daemon from before this, and a look that was cut: nothing is taken from it, and the caller asks the sandbox itself.
  const old = await server.daemonCheck(channel({ where, output: "", ranOn: 7, check: { passed: 3, failed: 0 } }) as never, false, { look: true });
  assert.deepEqual([old.look, old.git, old.unchangedMs], [undefined, undefined, undefined]);
  const cut = await server.daemonCheck(channel({ where, output: "", ranOn: 7, check: { passed: 3, failed: 0 }, look: { output: "x\n", error: "the look did not end in 10 s", ms: 10_000 } }) as never, false, { look: true });
  assert.equal(cut.look, undefined);
  assert.equal(changesGiven({ error: "not a git repository", where }), undefined);
  assert.equal(changesGiven({ where }), undefined);
  // The generation failed: the check's own reply says so, and the words are the ones /wait's answer drew.
  const failed = await server.daemonCheck(channel({ where: { ...where, generation: 8 }, output: "", buildFailed: { generation: 8, service: "api", lines: ["a", "src/index.ts(2,1): error TS1128"] } }) as never);
  const built = server.notChecked(failed.where, failed.buildFailed!);
  assert.equal(built.isError, true);
  assert.match(built.content[0]!.text, /\nNOT CHECKED: generation 8 failed to build \(api\), so there is no running code for it to check\. This is the build failing, not the wiring:\n {2}a\n {2}src\/index\.ts\(2,1\): error TS1128\nFix it; the next check waits for the new build\.$/);
  const dev = server.notChecked(where, { generation: 8, service: "api", lines: ["api's dev server failed after 3 s (exit 1).", "SyntaxError: x"] });
  assert.match(dev.content[0]!.text, /\nNOT CHECKED: api's dev server failed after 3 s \(exit 1\)\.\nSo there is no running code for generation 8 to check\. This is the dev server failing, not the wiring:\n {2}SyntaxError: x\nFix it; the next check waits for it\.$/);
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  const tool = source.slice(source.indexOf("async function workspaceCheck("), source.indexOf("async function workspaceCheck(") + 9000);
  const asked = tool.slice(tool.indexOf("if (channel && (direct || own)) {"), tool.indexOf("} else if (channel) {"));
  assert.ok(asked.length > 200 && !asked.includes('"/wait"') && !asked.includes("changesOf("), "nothing but /run is asked of the daemon on the way to the verdict");
  assert.match(tool, /\} else if \(channel\) \{\n    \/\/ A local slice with a workspace beside it: the barrier is passed first, and the check is this server's own\.\n    const waited = \(await channel\.request\("\/wait"/);
  // The picture is drawn from the look the reply carried: no exec is made for it.
  assert.match(source, /const looked = byDaemon\?\.look \? remote\.noteLook\(site, box, byDaemon\.look\) : undefined;\n  const canvas = await remote\.snapshot\(\{ tool: "railway_check", site, \.\.\.\(fork \? \{ fork \} : \{\}\), checks: results, \.\.\.\(looked\?\.rows && looked\.mounted \? \{ kept: true \} : \{\}\) \}\);/);
});

test("a page is asked until what serves it has settled: slow while the sandbox is busy is not a page that fails, and a page that does fail is a failed check in the words, the record and the trace", async () => {
  const { PAGES_AT_ONCE, describePages, pageEvidence, recordPages, requestSettled, unsettled } = await import("../../mcp/pages.ts");
  const server = await import("../../mcp/server.ts");
  const page = (path: string) => ({ service: "web", url: `https://web-x.example${path}` });
  // Each path answers by a script: "x" no answer, a number that status. At most PAGES_AT_ONCE are in flight.
  const script: Record<string, Array<number | "x">> = { "/": ["x", 502, 200], "/u/ada": [200], "/u/bob": ["x", "x", "x", "x", "x", "x", "x", "x", "x", "x", "x", "x"], "/boom": [500, 200], "/a": [200], "/b": [200], "/c": [200] };
  const asked: Record<string, number> = {};
  let flying = 0, most = 0, clock = 0;
  const fetcher = (async (url: string) => {
    const path = new URL(url).pathname;
    const turn = script[path]![Math.min(asked[path] ?? 0, script[path]!.length - 1)]!;
    asked[path] = (asked[path] ?? 0) + 1;
    flying += 1;
    most = Math.max(most, flying);
    await new Promise(resolve => setImmediate(resolve));
    flying -= 1;
    if (turn === "x") throw new Error("The operation was aborted due to timeout");
    return new Response("ok", { status: turn, headers: { "x-rlocal-generation": "7" } });
  }) as unknown as typeof fetch;
  const results = await requestSettled(Object.keys(script).map(page), { fetcher, settleMs: 60_000, now: () => clock, sleep: async ms => void (clock += ms) });
  const by = (path: string) => results.find(result => new URL(result.url).pathname === path)!;
  assert.equal(most <= PAGES_AT_ONCE, true, `never more than ${PAGES_AT_ONCE} at once (saw ${most})`);
  // No answer, then a gateway's 502, then 200: asked three times, and it is its last answer that counts.
  assert.deepEqual([by("/").status, by("/").asks, by("/").afterMs], [200, 3, 6000]);
  // Answered at once: asked once. The service's own 500 is its answer: not asked again.
  assert.deepEqual([by("/u/ada").asks, asked["/u/ada"], by("/boom").status, asked["/boom"]], [undefined, 1, 500, 1]);
  // Never answers: asked until the 60 s are over (2 s, 4 s, then every 8 s), and then it is a failure.
  assert.deepEqual([by("/u/bob").error !== undefined, by("/u/bob").asks, clock >= 60_000], [true, 10, true]);
  assert.deepEqual([unsettled({ service: "web", url: "u", status: 503, ms: 1 }), unsettled({ service: "web", url: "u", status: 500, ms: 1 }), unsettled({ service: "web", url: "u", status: 404, ms: 1 })], [true, false, false]);
  const said = describePages(results);
  assert.equal(said.failed, true);
  assert.match(said.text, /^A PAGE A PERSON WOULD OPEN FAILS: https:\/\/web-x\.example\/u\/bob did not answer; https:\/\/web-x\.example\/boom answered 500\./);
  assert.doesNotMatch(said.text.split("\n")[0]!, /web-x\.example\/ /, "the page that was only slow does not lead as a failure");
  assert.match(said.text, / {2}One page gave no answer at first and answered when asked again: slow while the sandbox was busy, not failing\. Each says how long it took\./);
  assert.match(said.text, / {2}200 web https:\/\/web-x\.example\/ \[asked 3 times: it did not answer at first, and answered 6 s after the first ask\]/);
  assert.match(said.text, / {2}NO ANSWER web https:\/\/web-x\.example\/u\/bob \(The operation was aborted due to timeout\) \[asked 10 times: still \d+ s after the first ask\]/);
  // Only slow pages: nothing fails.
  clock = 0;
  for (const key of Object.keys(asked)) delete asked[key];
  const slow = describePages(await requestSettled([page("/"), page("/u/ada")], { fetcher, now: () => clock, sleep: async ms => void (clock += ms) }));
  assert.equal(slow.failed, false);
  assert.match(slow.text, /^Pages requested as a browser would \(none answered 5xx\):/);
  // One truth. The canvas's tally: a failed page is a failed check, with its row; a page that answered adds nothing.
  assert.deepEqual(pageEvidence(by("/u/bob")), { group: "Page", ok: false, subject: "web", what: "GET /u/bob", target: "https://web-x.example/u/bob", detail: `no answer (The operation was aborted due to timeout), asked 10 times over ${Math.round(by("/u/bob").afterMs! / 1000)} s` });
  const canvas: Record<string, unknown> = { view: "railway-canvas", nodes: [], mode: "verify", phase: "ready", checks: { passed: 17, failed: 0, total: 17, verdict: "Wiring verified: 9 references", failures: [], results: [{ group: "Health", ok: true, subject: "web", what: "GET /health", target: "web", detail: "healthy" }] } };
  assert.equal(recordPages(canvas, results, "after the check"), 2);
  const checks = canvas.checks as { passed: number; failed: number; total: number; verdict: string; failures: Array<{ group: string; target: string }>; results: Array<{ group: string; ok: boolean }> };
  assert.deepEqual([checks.passed, checks.failed, checks.total], [17, 2, 19]);
  assert.match(checks.verdict, /^Not verified: 2 pages a person would open failed \(Wiring verified: 9 references\)$/);
  assert.deepEqual(checks.failures.map(row => [row.group, row.target]), [["Page", "https://web-x.example/u/bob"], ["Page", "https://web-x.example/boom"]]);
  assert.deepEqual(checks.results.map(row => [row.group, row.ok]), [["Page", false], ["Page", false], ["Health", true]]);
  const pagesRecord = canvas.pages as { asked: string; requested: number; failed: number; results: Array<{ url: string; asks?: number }> };
  assert.deepEqual([pagesRecord.asked, pagesRecord.requested, pagesRecord.failed, pagesRecord.results.find(row => row.url.endsWith("/"))?.asks], ["after the check", 7, 2, 3]);
  // The workspace reply's tally says the same.
  const reply: Record<string, unknown> = { check: { passed: 17, failed: 0, ran: "now" } };
  recordPages(reply, results, "after the check");
  assert.deepEqual([(reply.check as { failed: number }).failed, (reply.check as { failures: string[] }).failures[0]], [2, `Page: web GET /u/bob -> https://web-x.example/u/bob: ${pageEvidence(by("/u/bob")).detail}`]);
  // Pages that could not be judged (which services run is not known) are recorded and not counted.
  const unjudged: Record<string, unknown> = { check: { passed: 17, failed: 0 } };
  assert.equal(recordPages(unjudged, results, "after the check", false), 0);
  assert.deepEqual([(unjudged.check as { failed: number }).failed, (unjudged.pages as { failed: number }).failed], [0, 0]);
  // Nothing failed: the tally is the wiring's own.
  const fine: Record<string, unknown> = { checks: { passed: 17, failed: 0, total: 17, verdict: "Wiring verified", failures: [], results: [] } };
  assert.equal(recordPages(fine, [{ service: "web", url: "https://web-x.example/", status: 200, ms: 4 }], "with the check"), 0);
  assert.deepEqual([(fine.checks as { failed: number; total: number }).failed, (fine.checks as { total: number }).total, (fine.pages as { failed: number }).failed], [0, 17, 0]);
  // The trace records the result as it was: an error is an error, the tally is the result's, and "framed" means this result carries the picture.
  const failedResult = { content: [{ type: "text" as const, text: said.text }], structuredContent: canvas, isError: true };
  const traced = server.traceOf("railway_check", { fresh: true }, 249665, failedResult);
  assert.deepEqual([traced.isError, traced.framed, traced.checks, traced.pages], [true, true, { passed: 17, failed: 2 }, { requested: 7, failed: 2, asked: "after the check" }]);
  assert.deepEqual([server.traceOf("railway_check", {}, 5, { content: [{ type: "text", text: "x" }], structuredContent: reply }).framed, server.traceOf("railway_check", {}, 5, { content: [{ type: "text", text: "x" }], structuredContent: reply }).checks], [false, { passed: 17, failed: 2 }]);
  assert.equal(server.traceOf("railway_status", {}, 5, { content: [{ type: "text", text: "ok" }], structuredContent: { ...canvas, checks: undefined } }).isError, false);
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(source, /trace\(traceOf\(name, input, Date\.now\(\) - started, output\)\);/);
  assert.match(source, /recordPages\(ran\.structured, askedPages, "after the check", inSlice\.known\);/);
  assert.doesNotMatch(source, /isError: false, framed: framed\(name\)/);
});

test("pages asked while a check is in flight are the check's own only by the daemon's word; anything else is asked again after the verdict; they are asked early only of a sandbox this server last saw on production", async () => {
  const { standingPages } = await import("../../mcp/pages.ts");
  const wanted = [{ service: "web", url: "https://web.example/" }, { service: "web", url: "https://web.example/u/ada" }];
  const early = [{ ...wanted[0]!, status: 200, generation: "7", ms: 300 }, { ...wanted[1]!, status: 404, generation: "7", ms: 310 }];
  const facts = { generation: 7, unchangedMs: 60_000, elapsedMs: 6500, promoted: false };
  assert.deepEqual(standingPages(early, wanted, facts), early);
  // The stack changed under them (or may have): made live, promoted or restarted within the wait.
  assert.equal(standingPages(early, wanted, { ...facts, unchangedMs: 6000 }), undefined);
  assert.equal(standingPages(early, wanted, { ...facts, unchangedMs: 6500 }), undefined);
  assert.equal(standingPages(early, wanted, { ...facts, promoted: true }), undefined);
  // A daemon that does not say (from before this): asked after, as before.
  assert.equal(standingPages(early, wanted, { generation: 7, elapsedMs: 6500, promoted: false }), undefined);
  // Answered by another generation, or the router did not say which.
  assert.equal(standingPages([{ ...early[0]!, generation: "6" }, early[1]!], wanted, facts), undefined);
  assert.equal(standingPages([{ ...wanted[0]!, status: 200, ms: 3 }, early[1]!], wanted, facts), undefined);
  // A page that failed early is asked again: what leads a result is its answer after the verdict.
  assert.equal(standingPages([{ ...early[0]!, status: 502 }, early[1]!], wanted, facts), undefined);
  assert.equal(standingPages([{ ...wanted[0]!, ms: 20_000, error: "timeout" }, early[1]!], wanted, facts), undefined);
  // A page that was not asked early (the previews differ), and no page at all.
  assert.equal(standingPages([early[0]!], wanted, facts), undefined);
  assert.equal(standingPages([], [], facts), undefined);
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(source, /const known = onProduction\.get\(sandboxId\);\n  if \(!known \|\| Date\.now\(\) - known\.at > ON_PRODUCTION_MS\) return undefined;/);
  assert.match(source, /if \(name !== "railway_check" && name !== "railway_status"\) onProduction\.clear\(\);/);
  assert.match(source, /if \(ran\.where\.generation === ran\.where\.applied\) onProduction\.set\(channel!\.sandboxId!, \{ generation: ran\.on, at: Date\.now\(\) \}\);\n    else onProduction\.delete\(channel!\.sandboxId!\);/);
  assert.match(source, /const early = flight \? standingPages\(await flight\.asked, wanted, \{ generation: checked\?\.on, [^\n]*elapsedMs: flight\.elapsedMs, promoted: Boolean\(promotion\) \}\) : undefined;/);
});

test("a status asks the sandbox's daemon ONCE for its state, the look and the repository's facts; an exec only where the daemon cannot answer, and the result says which", async () => {
  const server = await import("../../mcp/server.ts");
  const where = { sandbox: { id: "4aa004c5-b4df-44a2-8b7a-9afeac89ec7d", name: "pinned-posts" }, branch: "pinned-posts", generation: 7, applied: 7 };
  const sent: Array<{ route: string; body: Record<string, unknown>; timeoutMs?: number }> = [];
  const said = await server.stateWithLook({ request: async (route: string, body: Record<string, unknown>, options?: { timeoutMs?: number }) => (sent.push({ route, body, ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) }), { where, modes: {}, look: { output: "__ps_done\n__mounted_done\n", exitCode: 0, ms: 90 }, git: { head: "a".repeat(40) } }) } as never);
  assert.deepEqual(sent, [{ route: "/state", body: { look: "containers", git: true }, timeoutMs: server.STATE_LOOK_MS }]);
  assert.equal(server.lookOf(said), "__ps_done\n__mounted_done\n");
  // No answer, an answer that is not the daemon's, a daemon from before this, a look that was cut: no look, so an exec.
  assert.equal(await server.stateWithLook({ request: async () => { throw new Error("closed"); } } as never), undefined);
  assert.equal(await server.stateWithLook({ request: async () => ({ error: "no route" }) } as never), undefined);
  assert.equal(server.lookOf({}), undefined);
  assert.equal(server.lookOf({ look: { output: "x", error: "the look did not end in 10 s" } }), undefined);
  assert.equal(server.lookOf(undefined), undefined);
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  const status = source.slice(source.indexOf("async function sandboxStatus("), source.indexOf("async function sandboxShow("));
  // The one answer is used for everything the status read the daemon for: the picture, the changes, the home's state, and the building line.
  assert.match(status, /if \(noted\?\.rows && noted\.mounted\) \{\n        lookedBy = "daemon";\n        return remote\.snapshot\(\{ tool: "railway_status", site, \.\.\.\(fork \? \{ fork \} : \{\}\), withForks: true, kept: true \}\);/);
  assert.match(status, /if \(changes\) changesKept\.set\(channel\.sandboxId, \{ at: Date\.now\(\), changes \}\);/);
  assert.match(status, /const homeState = homeChannel \? \(daemonSaid \?\? \(await within\(homeChannel\.request\("\/state", \{\}, \{ timeoutMs: 5000 \}\)/);
  assert.match(source, /const just = name === "railway_status" && channel\.sandboxId \? stateKept\.get\(channel\.sandboxId\) : undefined;\n  let state = just && Date\.now\(\) - just\.at < STATE_KEPT_MS \? \(just\.state as Said\) : await ask\(\);/);
  // Which was used is on the result, and said in words when the daemon was asked and did not answer.
  assert.match(status, /answer\.structuredContent\.lookedBy = lookedBy;/);
  assert.match(status, /What runs was read by an exec in the sandbox: its daemon did not answer in \$\{silentAfterMs \/ 1000\} s\./);
  // The first answer from a sandbox's daemon opens the connection to it: that call is given the time the connection
  // needs, and every call after one answer has the short bound (found live: the first status fell back at 4 s).
  assert.deepEqual([server.STATE_FIRST_MS, server.STATE_LOOK_MS, server.stateBound("never-answered")], [10_000, 4000, 10_000]);
  assert.match(status, /const bound = stateBound\(channel\.sandboxId\);\n    const said = await stateWithLook\(channel, bound\);\n    daemonSilent = !said;\n    silentAfterMs = bound;\n    if \(said\) stateAnswered\.add\(channel\.sandboxId\);/);
  sent.length = 0;
  await server.stateWithLook({ request: async (route: string, body: Record<string, unknown>, options?: { timeoutMs?: number }) => (sent.push({ route, body, ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) }), { where }) } as never, server.STATE_FIRST_MS);
  assert.equal(sent[0]!.timeoutMs, 10_000);
  // A view, and a start that is still running, are never the daemon's to answer this way.
  assert.match(status, /const box = input\.view \? undefined : remote\.boxOf\(site, fork\);\n    const channel = box && remote\.readJob\(site, fork\)\?\.job\.state !== "running" \? channelFor/);
});

test("railway_plan says in one line when the sandbox's Railway file differs from the checkout's, from the one request the plan already makes: each side's diff against the commit the sandbox was seeded from; nothing is said when they are the same or it cannot be told", async () => {
  const { fileDiffers, hunksOf, PLAN_FILE_DIFFERS } = await import("../../mcp/changes.ts");
  const { checkoutDiff } = await import("../../mcp/server.ts");
  const { scratchDir } = await import("../temp.ts");
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const checkout = scratchDir("rlocal-plan-checkout-");
  const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
  const file = (lines: string[]) => `${lines.join("\n")}\n`;
  const start = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
  writeFileSync(join(checkout, "railway.ts"), file(start));
  git(checkout, "init", "-q", "-b", "main");
  git(checkout, "add", "-A");
  git(checkout, "commit", "-q", "-m", "one");
  const base = git(checkout, "rev-parse", "HEAD").trim();
  // The sandbox's workspace is a clone at that commit; its daemon's diff is asked as src/workspace-server.ts gitFacts asks it.
  const sandbox = scratchDir("rlocal-plan-sandbox-");
  git(sandbox, "clone", "-q", checkout, ".");
  const daemonDiff = () => ({ base, diff: git(sandbox, "-c", "core.quotePath=false", "diff", base, "--", "railway.ts").replace(/\n$/, "") });
  const differs = () => fileDiffers(daemonDiff(), checkoutDiff(checkout, base, "railway.ts"));
  // Neither changed it.
  assert.equal(differs(), false);
  // An agent changed it in the sandbox (two places, far apart): it differs, and the line is the decision's.
  const edited = start.map((line, index) => (index === 3 ? "replicas: 2" : index === 30 ? "port: 8080" : line));
  writeFileSync(join(sandbox, "railway.ts"), file(edited));
  assert.equal(differs(), true);
  assert.equal(PLAN_FILE_DIFFERS, "This plan is drawn from the Railway file in your checkout. The sandbox plans from its own copy in the workspace, and that copy differs from yours: what runs there is what railway_status says.");
  // The same change made in the checkout: the same file, whatever this machine's git is configured to draw a diff with.
  writeFileSync(join(checkout, "railway.ts"), file(edited));
  git(checkout, "config", "diff.algorithm", "histogram");
  git(checkout, "config", "diff.context", "10");
  git(checkout, "config", "diff.noprefix", "true");
  assert.equal(differs(), false);
  // Committed on either side, it is still the same file: the diff is of the working tree against the base.
  git(sandbox, "commit", "-q", "-am", "two replicas");
  assert.equal(differs(), false);
  git(checkout, "commit", "-q", "-am", "the same, here");
  assert.equal(differs(), false);
  // One more line here only.
  writeFileSync(join(checkout, "railway.ts"), file([...edited, "region: us-west2"]));
  assert.equal(differs(), true);
  // It cannot be told: no base, another base, a diff that was cut, a daemon that did not answer, a commit or a file this checkout does not have.
  assert.equal(fileDiffers({ diff: "" }, checkoutDiff(checkout, base, "railway.ts")), undefined);
  assert.equal(fileDiffers({ base: "f".repeat(40), diff: "" }, checkoutDiff(checkout, base, "railway.ts")), undefined);
  assert.equal(fileDiffers({ ...daemonDiff(), diffCut: true }, checkoutDiff(checkout, base, "railway.ts")), undefined);
  assert.equal(fileDiffers({ base }, checkoutDiff(checkout, base, "railway.ts")), undefined);
  assert.equal(fileDiffers(undefined, checkoutDiff(checkout, base, "railway.ts")), undefined);
  assert.equal(checkoutDiff(checkout, "f".repeat(40), "railway.ts"), undefined);
  assert.equal(checkoutDiff(checkout, base, "no-such.ts"), undefined);
  assert.equal(checkoutDiff(checkout, base, "../railway.ts"), undefined);
  assert.equal(fileDiffers(daemonDiff(), undefined), undefined);
  // Only what changed is compared: the header (blob names, path prefixes) is not.
  assert.equal(hunksOf("diff --git a/railway.ts b/railway.ts\nindex 1..2 100644\n--- a/railway.ts\n+++ b/railway.ts\n@@ -1 +1 @@\n-a\n+b"), "@@ -1 +1 @@\n-a\n+b");
  assert.deepEqual([hunksOf(""), hunksOf(undefined)], ["", ""]);
  // One request, the one the plan made before; the line goes right after the plan's own picture, and only when they differ.
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  const plan = source.slice(source.indexOf("async function sandboxPlan("), source.indexOf("async function sandboxUp("));
  assert.equal(plan.split("changesOf(").length - 1, 1);
  assert.equal(plan.split(".request(").length - 1, 0);
  assert.match(plan, /changesOf\(channel, \{ diff: true, paths: \[railwayFile\], diffBytes: 400_000 \}\)/);
  assert.match(plan, /if \(fileDiffers\(inSandbox, inSandbox\?\.base \? checkoutDiff\(site\.root, inSandbox\.base, railwayFile\) : undefined\)\) lines\.splice\(1, 0, PLAN_FILE_DIFFERS\);/);
});

test("a sweep is on the fork tree from the moment it is asked for: the view already open is told it is running, draws each fork as it is asked for, taken and started, and each verdict as it lands", async () => {
  // Real threads (S9 at four, twice): railway_sweep ran 102 s and the only frame on screen was the base's bring-up,
  // with no fork row; the rows appeared when the call returned. The sweep's own frame exists only at its end.
  const remote = await import("../../mcp/remote.ts");
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "sweep-asked-"));
  try {
    const stateDir = join(dir, ".rlocal");
    mkdirSync(join(stateDir, "mcp", "forks"), { recursive: true });
    const site = { stateDir, root: dir, slug: "launchpad", remoteProject: "launchpad", evaluated: { root: dir, project: { name: "launchpad" } } } as never;
    const base = { id: "base-0000", environment: "env", domains: {}, volumes: {} };
    const tree = (saved: unknown = base) => remote.forkTree(site, { services: [] } as never, saved as never);
    assert.equal((await tree()).running, undefined, "no sweep: the tree says nothing of one");
    const seen: string[] = [];
    await remote.noteSweepAsked(site, 4, async () => {
      // Asked for, nothing made yet: the tree says a sweep of four is running, and the sweep's own wait for its forks does not wait on itself.
      const first = await tree();
      assert.deepEqual([first.running?.what, first.running?.candidates, first.running?.landed], ["sweep", 4, 0]);
      assert.deepEqual(remote.pendingOf(site).map(entry => entry.kind), [], "the wait for the forks is not a wait for the sweep");
      seen.push(first.forks.map(fork => `${fork.label}:${fork.state}`).join(" "));
      // The sweep's railway_fork starts the job with the names: a row each, forking.
      const job = { id: "j1", pid: process.pid, startedAt: new Date().toISOString(), args: [], log: join(stateDir, "mcp", "j1.log"), exit: join(stateDir, "mcp", "j1.exit"), labels: ["sweep-1", "sweep-2"] };
      writeFileSync(join(stateDir, "mcp", "sandbox-fork.json"), JSON.stringify(job));
      seen.push((await tree()).forks.map(fork => `${fork.label}:${fork.state}`).join(" "));
      // One is made and up; a verdict lands in it (written the moment it exists), beside one an earlier sweep left.
      const made = [{ id: "aaaa-1111", label: "sweep-1", parent: "base-0000", domains: { api: "api-1.x" }, createdAt: new Date().toISOString() }, { id: "old-9999", label: "old-1", parent: "base-0000", domains: { api: "api-9.x" }, createdAt: "2026-12-01T00:00:00.000Z" }];
      await new Promise(resolve => setTimeout(resolve, 5));
      remote.writeSweep(site, { at: new Date().toISOString(), service: "api", command: "try {candidate}", wallMs: 1, sumMs: 1, rows: [{ fork: "old-1", sandbox: "old-9999", result: { candidate: "before", verdict: "pass", label: "Passed", note: "", at: "2026-12-01T00:10:00.000Z" } }, { fork: "sweep-1", sandbox: "aaaa-1111", result: { candidate: "quick", verdict: "fail", label: "Failed", note: "exit 3", at: new Date().toISOString() } }] } as never);
      const later = await tree({ ...base, forks: made, forking: ["sweep-2"] });
      assert.equal(later.running?.landed, 1, "only this sweep's verdicts are counted");
      seen.push(later.forks.map(fork => `${fork.label}:${fork.state}${fork.result && fork.result.at >= later.running!.since ? `:${fork.result.candidate}=${fork.result.verdict}` : ""}`).join(" "));
    });
    assert.deepEqual(seen, ["", "sweep-1:forking sweep-2:forking", "old-1:ready sweep-1:ready:quick=fail sweep-2:forking"]);
    assert.equal(new Set(seen.filter(Boolean)).size, 2, "the harness's check: two different sets of fork rows, one with a fork forking");
    assert.equal((await tree()).running, undefined, "the sweep answered: no longer said to be running");
    // It stops being said when the sweep throws, too.
    await assert.rejects(remote.noteSweepAsked(site, 2, async () => { throw new Error("refused"); }), /refused/);
    assert.equal(remote.sweepAsked(site), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // The server: the whole call is under the note, from before its forks are made.
  const server = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(server, /return site \? remote\.noteSweepAsked\(site, candidateCount\(input\.candidates\), \(\) => sweepNow\(input\)\) : sweepNow\(input\);/);
  const { candidateCount } = await import("../../mcp/server.ts");
  assert.deepEqual([candidateCount(["a", "b", "c"]), candidateCount({ quick: "true", slow: { command: "sleep 1" } }), candidateCount(undefined)], [3, 2, 0]);
  // The page: the frame a bring-up opened draws the fork tree while a sweep runs, and its own picture again after; it
  // keeps asking once the start has ended (slowly), or it would never learn of the sweep.
  const page = readFileSync(new URL("../../mcp/app/canvas.html", import.meta.url), "utf8");
  const running = /const sweepRunning = [^\n]*/.exec(page)![0];
  const mode = /function currentMode\(\) \{[\s\S]*?\n  \}/.exec(page)![0];
  const modeOf = (S: unknown): string => new Function("S", `${running}\n${mode}\nreturn currentMode();`)(S) as string;
  const ready = { phase: "ready", forkTree: { forks: [] } };
  assert.equal(modeOf({ family: "up", data: ready }), "ready");
  assert.equal(modeOf({ family: "up", data: { ...ready, forkTree: { forks: [], running: { what: "sweep", candidates: 4, since: "x", landed: 0 } } } }), "forks");
  assert.equal(modeOf({ family: "check", data: { ...ready, checks: {}, forkTree: { forks: [], running: {} } } }), "verify", "only the bring-up's frame changes its picture");
  assert.match(page, /const upWatch = S\.family === "up" && S\.data && \(S\.data\.phase === "ready" \|\| S\.data\.phase === "degraded"\) && Boolean\(S\.data\.sandbox && S\.data\.sandbox\.id\);/);
  assert.match(page, /S\.data\.phase === "starting" \|\| sweepNow \|\| upWatch\);/);
  assert.match(page, /result: since && fork\.result && fork\.result\.at >= since \? fork\.result : undefined/);
  assert.match(page, /fork\.result && !base \? `\$\{esc\(fork\.result\.candidate\)\} · \$\{esc\(fork\.result\.label\)\}`/);
});

test("a view's refresh starts no exec it waits for, asks the platform's list beside itself, and looks again less often while nothing moves", async () => {
  // Measured in real threads on 8419664: 0.24 to 0.35 s a refresh while a start runs, 3.06 s (three forks) and 4.05 s
  // (four to seven) once it had ended: 478 s of server time in a 760 s thread. Not a cost per fork: once the start's
  // job had ended every refresh asked for a fresh look (`fresh: … || job?.state !== "running"`), an exec in the base.
  const remote = await import("../../mcp/remote.ts");
  assert.deepEqual([remote.LOOK_AGAIN_MS, remote.LOOK_AGAIN_RESTING_MS], [3000, 30_000]);
  const source = readFileSync(new URL("../../mcp/remote.ts", import.meta.url), "utf8");
  // The kept look: what was last read, and a new look started only when that is old (older still while nothing moves).
  assert.match(source, /if \(age > restMs\) void fetch\(\)\.catch\(\(\) => \{\}\);\n  return cached\.rows;/);
  assert.match(source, /\}, input\.kept && input\.resting \? LOOK_AGAIN_RESTING_MS : LOOK_AGAIN_MS\)/);
  // The platform's list of sandboxes (which fork is gone): the one it has, and a new one asked for beside it.
  assert.match(source, /const had = kept \? liveCache\?\.ids : undefined;/);
  assert.match(source, /return had \?\? liveAsking;/);
  assert.match(source, /await forkTree\(site, plan, saved, input\.kept === true\)/);
  const server = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(server, /const resting = remote\.pendingOf\(site, fork\)\.length === 0 && !remote\.sweepAsked\(site\);/);
});

test("the status of a sandbox that no longer exists says that and what to come back to, and nothing as though it were there; a start over its record says nothing of it", async () => {
  const { goneResult, upOverGone } = await import("../../mcp/server.ts");
  const canvas = { project: "launchpad", target: "sandbox", slice: { off: ["worker"] }, phase: "stopped", nodes: [{ name: "web", state: "stopped", url: "https://web-old.example" }], sandbox: { id: "6ed1e3e8", previews: [{ service: "web", url: "https://web-old.example" }], panelUrl: "https://panel" }, job: { id: "bc96d337" } } as never;
  const said = goneResult(canvas, ['YOUR WORK WAS SAVED as "mine"', "", "Sandbox 6ed1e3e8 no longer exists: a sandbox removes itself when idle.", "Saved by THIS checkout: mine"]);
  const words = said.content[0]!.text;
  assert.equal(words, 'YOUR WORK WAS SAVED as "mine"\nSandbox 6ed1e3e8 no longer exists: a sandbox removes itself when idle.\nSaved by THIS checkout: mine');
  assert.doesNotMatch(words, /Your workspace is sandbox|Runs in sandbox|preview|web-old|finished in|stopped/);
  const facts = said.structuredContent as { sandbox: unknown; services: unknown[]; job?: unknown; phase: string; summary: string };
  assert.deepEqual(facts.sandbox, { id: "6ed1e3e8", state: "gone", previews: [] });
  assert.deepEqual([facts.services, facts.job, facts.phase, facts.summary], [[], undefined, "stopped", words]);
  const server = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(server, /if \(gone\) return goneResult\(canvas, \[remote\.ownSaveLead\(savesNow\), comeBack\]\);/);
  // A start over the record of a sandbox that is gone: until its job writes the new one's record, the old one is not this checkout's sandbox.
  const remote = await import("../../mcp/remote.ts");
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "record-gone-"));
  const backend = process.env.RLOCAL_SANDBOX_TARGET;
  process.env.RLOCAL_SANDBOX_TARGET = "raildev";
  try {
    const stateDir = join(dir, ".rlocal");
    mkdirSync(stateDir, { recursive: true });
    const site = { stateDir, root: dir } as never;
    const write = (id: string) => writeFileSync(join(stateDir, "sandbox.raildev.json"), JSON.stringify({ id, domains: { web: "web-old.example" }, volumes: {} }));
    write("old-1111");
    assert.equal(remote.recordThere(site)?.id, "old-1111");
    remote.noteRecordGone(site, "old-1111");
    assert.equal(remote.recordThere(site), undefined, "noted gone: not what a picture of this checkout's sandbox is made from");
    assert.equal(remote.record(site)?.id, "old-1111", "the record itself is the client's and is left as it is");
    write("new-2222");
    assert.equal(remote.recordThere(site)?.id, "new-2222", "the start's job wrote the new one");
  } finally {
    if (backend === undefined) delete process.env.RLOCAL_SANDBOX_TARGET;
    else process.env.RLOCAL_SANDBOX_TARGET = backend;
    rmSync(dir, { recursive: true, force: true });
  }
  const remoteSource = readFileSync(new URL("../../mcp/remote.ts", import.meta.url), "utf8");
  assert.match(remoteSource, /export async function snapshot\(input: SnapshotInput\): Promise<Canvas> \{\n  const \{ site \} = input;\n  const saved = recordThere\(site\);/);
  assert.match(server, /const lost = Boolean\(saved\?\.id\) && !fork && \(await remote\.isGone\(site, 8000\)\);\n  if \(lost\) remote\.noteRecordGone\(site, saved!\.id\);/);
  assert.match(server, /const reused = there && !\(asked && existing\?\.template !== asked\);/);
  assert.match(server, /remote\.snapshot\(\{ tool: "railway_up", site, \.\.\.\(fork \? \{ fork \} : \{\}\), \.\.\.\(lost && Object\.keys\(carried\)\.length \? \{ volumes: carried \} : \{\}\) \}\);/);
  assert.equal(upOverGone("6ed1e3e8"), ": sandbox 6ed1e3e8, where this checkout last ran, no longer exists, so a new one is being created in its place (its addresses no longer answer). railway_status says how the new one began and when it is READY.");
});

test("a duration rlocal printed as 2m60s is said as 3m0s; a question about which place a call is for is a tool result, not an exception; six tools carry the app", async () => {
  const { parseUpLog, tidyDuration } = await import("../../mcp/model.ts");
  assert.equal(tidyDuration("2m60s"), "3m0s");
  assert.equal(tidyDuration("12m60s"), "13m0s");
  assert.deepEqual(["2m59s", "59.6s", "812ms", "1m5s"].map(tidyDuration), ["2m59s", "59.6s", "812ms", "1m5s"]);
  assert.equal(parseUpLog("Ready in 2m60s\n").readyIn, "3m0s");
  // The question back (a local slice and a sandbox on record, nothing chooses) from where railway_run is routed.
  const server = await import("../../mcp/server.ts");
  const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "which-target-")));
  const env = { target: process.env.RAILWAY_MCP_TARGET, backend: process.env.RLOCAL_SANDBOX_TARGET };
  delete process.env.RAILWAY_MCP_TARGET;
  process.env.RLOCAL_SANDBOX_TARGET = "raildev";
  try {
    mkdirSync(join(root, ".railway", "local"), { recursive: true });
    writeFileSync(join(root, ".railway", "railway.ts"), "export default {};\n");
    writeFileSync(join(root, ".railway", "local", "sandbox.raildev.json"), JSON.stringify({ id: "c1d35258-0000", name: "launchpad-5bf6", domains: {}, volumes: {} }));
    writeFileSync(join(root, ".railway", "local", "apply-server.json"), JSON.stringify({ pid: process.pid }));
    const asked = await server.callTool("railway_run", { cwd: root, service: "api", command: "true" });
    assert.equal(asked.isError, true);
    assert.match(asked.content[0]!.text, /BOTH a local slice running on this machine/);
  } finally {
    if (env.target === undefined) delete process.env.RAILWAY_MCP_TARGET;
    else process.env.RAILWAY_MCP_TARGET = env.target;
    if (env.backend === undefined) delete process.env.RLOCAL_SANDBOX_TARGET;
    else process.env.RLOCAL_SANDBOX_TARGET = env.backend;
    rmSync(root, { recursive: true, force: true });
  }
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(source, /Six tools carry an MCP App/);
  assert.equal(source.match(/_meta: withApp,/g)?.length, 6);
});

test("a listing asks each sandbox's daemon at once, beside the read that locates its workspace: the read is waited for only when the daemon did not answer where a sandbox of this project keeps it", async () => {
  // Measured (a server's first status where nothing runs, three other sandboxes in the environment): the read ran to
  // its 3 s bound for every sandbox, and only then was each daemon asked (2 to 3.4 s on a new connection): 6.0 to 7.3 s
  // a status, 3.9 to 5.4 s with the two asked together.
  const { survey, setLocate } = await import("../../mcp/sandboxes.ts");
  const live = [
    { id: "aaaaaaaa-0000-4000-8000-000000000001", name: "launchpad-same", status: "RUNNING" },
    { id: "bbbbbbbb-0000-4000-8000-000000000002", name: "other-project", status: "RUNNING" },
    { id: "cccccccc-0000-4000-8000-000000000003", name: "launchpad-silent", status: "RUNNING" },
  ] as never[];
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  // The first's read never returns; the second's says another directory after 80 ms; the third's says the same directory.
  setLocate(async (_environment, id) => (id.startsWith("aaaa") ? new Promise<string>(() => {}) : id.startsWith("bbbb") ? (await sleep(80), "/work/other") : "/work/launchpad"));
  const awake = setTimeout(() => {}, 5000);
  try {
    const asked: string[] = [];
    const timed: Array<{ id: string; locateMs: number; stateMs?: number }> = [];
    const began = Date.now();
    const rows = await survey(live, "env", "/work/launchpad", {
      locateMs: 400,
      timeoutMs: 400,
      timed: row => timed.push(row),
      state: async (sandbox, projectDir) => {
        const name = (sandbox as { name: string }).name;
        asked.push(`${name} at ${projectDir}`);
        if (name === "launchpad-same") return { where: { branch: "same", generation: 2, applied: 2 } };
        if (name === "other-project" && projectDir === "/work/other") return { where: { branch: "other", generation: 5, applied: 5 } };
        throw new Error(`no workspace daemon answers at ${projectDir}`);
      },
    });
    assert.ok(Date.now() - began < 350, `nobody waited for a read that never returns: ${Date.now() - began} ms`);
    const doing = Object.fromEntries(rows.map(row => [row.name, row.doing]));
    assert.equal(doing["launchpad-same"]!.where?.branch, "same", "answered where this project keeps its workspace: its read was not waited for");
    assert.equal(doing["other-project"]!.where?.branch, "other", "not there: asked again where its own record says its workspace is");
    assert.equal(doing["launchpad-silent"]!.error, "no workspace daemon answers at /work/launchpad", "the read says the same place: the daemon's own refusal is the answer, asked once");
    assert.deepEqual(asked.sort(), ["launchpad-same at /work/launchpad", "launchpad-silent at /work/launchpad", "other-project at /work/launchpad", "other-project at /work/other"]);
    assert.equal(timed.find(row => row.id.startsWith("aaaa"))?.locateMs, 0);
  } finally {
    clearTimeout(awake);
    setLocate(undefined);
  }
});

test("rlocal's own duration never prints sixty seconds: 179.6 s is 3m0s, 59.96 s is 1m0s", async () => {
  const { duration } = await import("../../src/ui.ts");
  assert.deepEqual([179_600, 179_400, 59_960, 59_940, 61_000, 3_599_600, 999.6, 812, 12_100].map(duration), ["3m0s", "2m59s", "1m0s", "59.9s", "1m1s", "60m0s", "1.0s", "812ms", "12.1s"]);
});

test("a fork's and a sweep's result are drawn from the look this server already has of the base, not from one more exec", () => {
  const server = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(server, /remote\.snapshot\(\{ tool: "railway_fork", site, withForks: true, \.\.\.\(remote\.lookedAt\(saved\) \? \{ kept: true \} : \{\}\) \}\);/);
  assert.match(server, /remote\.snapshot\(\{ tool: "railway_sweep", site, withForks: true, \.\.\.\(remote\.lookedAt\(fresh\) \? \{ kept: true \} : \{\}\) \}\);/);
});

test("while a fork job runs the server opens its connection to each fork as it comes up: once starting, once ready, and it ends with the job", async () => {
  const { warmForks } = await import("../../mcp/server.ts");
  const site = {} as Parameters<typeof warmForks>[0];
  let steps: { label: string; step: string }[] = [{ label: "fork-1", step: "queued" }, { label: "fork-2", step: "booting" }];
  let inFlight = 2;
  let looks = 0;
  const asked: string[] = [];
  warmForks(site, async label => (asked.push(label), label === "fork-2" ? Promise.reject(new Error("no daemon yet")) : undefined), { progress: () => ((looks += 1), steps), inFlight: () => inFlight, everyMs: 5 });
  const tick = () => new Promise(resolve => setTimeout(resolve, 25));
  await tick();
  assert.deepEqual(asked, [], "a fork that does not exist yet is not asked");
  steps = [{ label: "fork-1", step: "starting" }, { label: "fork-2", step: "booting" }];
  await tick();
  assert.deepEqual(asked, ["fork-1"], "asked once while its slice starts, not at every look");
  steps = [{ label: "fork-1", step: "ready" }, { label: "fork-2", step: "ready" }, { label: "fork-3", step: "failed" }];
  inFlight = 0;
  await tick();
  assert.deepEqual(asked.sort(), ["fork-1", "fork-1", "fork-2"], "asked again when ready; a refusal is nothing; a failed fork is not asked");
  const seen = looks;
  await tick();
  assert.equal(looks, seen, "the job is over: nothing looks any more");
});

test("an export's small bundle comes back on an exec's own output, used only with its checksum; anything else is read by the Files API", async () => {
  const { readSmall } = await import("../../src/sandbox.ts");
  const { createHash } = await import("node:crypto");
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const bytes = Buffer.from(Array.from({ length: 5000 }, (_, at) => (at * 31) % 256));
  const sum = createHash("sha256").update(bytes).digest("hex");
  const wrapped = bytes.toString("base64").replace(/(.{76})/g, "$1\n");
  const files: string[] = [];
  const viaFiles = async (path: string) => (files.push(path), Buffer.from("from the Files API"));
  assert.deepEqual(await readSmall(async () => ({ status: 0, output: `${sum}\n${wrapped}\n` }), viaFiles, "/work/.rlocal/a.bundle"), bytes);
  assert.deepEqual(files, [], "whole and checked: the Files API is not asked");
  const other = [
    async () => ({ status: 0, output: `${sum}\n${wrapped.slice(0, 2000)}` }),
    async () => ({ status: 7, output: "" }),
    async () => ({ status: 0, output: "" }),
    async () => ({ status: 0, output: `sh: sha256sum: not found\n${wrapped}` }),
    async () => Promise.reject(new Error("the exec did not open")),
  ];
  for (const run of other) assert.equal(String(await readSmall(run, viaFiles, "/b")), "from the Files API");
  assert.equal(files.length, other.length, "cut short, too large, empty, no checksum, no exec: each read by the Files API");
  // The script itself, in a real shell, where this machine has the two commands it uses.
  if (spawnSync("sh", ["-c", "command -v sha256sum && command -v base64"]).status === 0) {
    const dir = mkdtempSync(join(tmpdir(), "read-small-"));
    try {
      const path = join(dir, "it's a.bundle");
      writeFileSync(path, bytes);
      const sh = async (script: string) => {
        const ran = spawnSync("sh", ["-c", script], { encoding: "utf8" });
        return { status: ran.status ?? 1, output: `${ran.stdout}${ran.stderr}` };
      };
      assert.deepEqual(await readSmall(sh, viaFiles, path), bytes);
      assert.equal(String(await readSmall(sh, viaFiles, path, 100)), "from the Files API", "over the limit: not sent on the exec's output");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
