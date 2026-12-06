import assert from "node:assert/strict";
import { test } from "node:test";
import { changesOf, describeChanges, describeDiff, newestVerified, verifiedOf } from "../../mcp/changes.ts";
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
  // Ship goes by the newer record: the daemon's own when it ran the check, this server's when it ran it since.
  const kept = verifiedOf(changes, WHERE.sandbox.id, new Date("2026-12-05T23:00:00Z"));
  assert.equal(newestVerified(changes, WHERE.sandbox.id, kept)?.at, "2026-12-05T23:30:00.000Z");
  assert.deepEqual(newestVerified(changes, WHERE.sandbox.id, kept)?.uncommitted, ["apps/api/src/list.ts"]);
  assert.equal(newestVerified(changes, WHERE.sandbox.id, { ...kept, at: "2026-12-05T23:45:00.000Z" })?.at, "2026-12-05T23:45:00.000Z");
  assert.equal(newestVerified({ ...changes, verified: undefined }, WHERE.sandbox.id, undefined), undefined);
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
    assert.match(failed.content[0]!.text, /NOTHING WAS CHANGED \(all or none\): operation 2 of 2 \(apps\/web\/b\.ts\) was refused/);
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
    assert.match(raced.content[0]!.text, /the file is not what the hash you passed names/);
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
  assert.match(one, /^On this machine apps\/web\/views\.js is now OLD: the copy here is the code as it was when the sandbox was created, and nothing updates it\. From here on read it with railway_read or railway_search, not from disk\.$/);
  assert.match(behindAfterEdit(["a.ts", "b.ts"], ["a.ts", "b.ts", "c.ts"]), /a\.ts, b\.ts are now OLD[\s\S]*read them with railway_read[\s\S]*\(1 other file here is old too: railway_status lists them\)/);
  assert.match(behindInStatus(["a.ts", "b.ts"]), /2 files have changed in the sandbox since, so on this machine they are OLD: a\.ts, b\.ts\. Read them with railway_read or railway_search; a read from disk shows the old code\. Nothing was blocked and nothing here was written\./);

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
  assert.match(left, /^The work is in your repository as the branch rlocal-052f4c33\/pinned: remote-tracking branches, exported before the delete \(git log rlocal-052f4c33\/pinned\)\. Nothing was merged into your own branches or files\. NOT everything of rlocal-229a57a3\/pinned-try-2 \(fork try-2\) could be verified as exported/);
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
    assert.match(twice.text, /NOTHING WAS CHANGED \(all or none\): operation 1 of 1 \(svc\/hash3\/count\.ts\) was refused: the file is not what the hash you passed names/);
    assert.match(twice.text, new RegExp(`The file's hash is now ${second}\\. If you were repeating an edit, it may already be applied: read the file before deciding\\.`));
    assert.equal(live.files.get(P), "export const count = 1 + 1;\n", "ONE write: the second sending did not apply again");
    assert.equal(live.generation, 2);
    assert.deepEqual(routes("/edit").map(request => (request.body.operations as Array<{ hash?: string }>)[0]!.hash), [first, first], "what the daemon was sent is the caller's hash both times, not one this server moved on");
    assert.equal(routes("/read").length, 1, "the server read nothing of its own: the one read is the agent's");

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
    assert.match(short.text, /NOTHING WAS CHANGED.*The file's hash is now [0-9a-f]{16}\./s);
    assert.equal((routes("/edit").at(-1)!.body.operations as Array<{ hash?: string }>)[0]!.hash!.length, 12);

    // railway_write: a new file needs none; over a file that exists none is refused by the daemon (no read made for it), and the file's hash lets it through.
    assert.equal((await call("railway_write", { path: "svc/hash3/new.ts", content: "new\n" })).isError, false);
    const clobber = await call("railway_write", { path: "svc/hash3/c.ts", content: "clobber\n" });
    assert.match(clobber.text, /NOTHING WAS CHANGED.*The file's hash is now /s);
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

test("railway_open on a fork: the host's state its disk carried from the base is found, the carried environment id is removed once and never under a running server, and the result says what was carried and what was done", async () => {
  const { describeCarried, HOST_ENVIRONMENT_ID, HOST_OPENED_FOR } = await import("../../mcp/open.ts");
  const base = { sandboxId: "052f4c33-255f-4150-818a-13ade27709bd", environmentId: "env-1", name: "pinned", projectDir: "/work/launchpad" };
  const fork = { ...base, sandboxId: "229a57a3-0000-0000-0000-000000000000", name: "pinned-try-1", fork: true };
  assert.doesNotMatch(prepareScript(base, "n"), /__carried|rm -f/, "a sandbox that is not a fork: nothing is looked for and nothing removed");
  const script = prepareScript(fork, "n");
  assert.ok(script.includes(`rm -f ${HOST_ENVIRONMENT_ID}`) && script.includes(HOST_OPENED_FOR));
  // Run the script's own lines for the carried state against a scratch root, as sh would in the sandbox.
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync, spawn } = await import("node:child_process");
  const root = mkdtempSync(join(tmpdir(), "rlocal-carried-"));
  const lines = (target: typeof fork | typeof base) => prepareScript(target, "n").split("\n").filter(line => /CARRIED|rlocal-opened-for/.test(line)).join("\n").replaceAll("/root/.t3", `${root}/.t3`);
  const run = (target: typeof fork | typeof base, serving = "") => spawnSync("sh", ["-c", `SP=${serving}\n${lines(target)}`], { encoding: "utf8" }).stdout.trim();
  try {
    assert.equal(run(fork), "__carried none", "no host state on the disk");
    assert.equal(existsSync(join(root, ".t3")), false, "and none is made");
    mkdirSync(join(root, ".t3/userdata"), { recursive: true });
    writeFileSync(join(root, ".t3/userdata/environment-id"), "base-environment");
    // The base is opened: it is not a fork, its id stays, and the disk is marked as the base's.
    assert.equal(run(base), "");
    assert.equal(readFileSync(join(root, ".t3/userdata/environment-id"), "utf8"), "base-environment");
    assert.equal(readFileSync(join(root, ".t3/rlocal-opened-for"), "utf8"), base.sandboxId);
    // The fork's disk is that disk. A host's server already running on it: nothing is touched, and the disk is not marked as the fork's.
    const alive = spawn("sleep", ["30"]);
    assert.equal(run(fork, String(alive.pid)), "__carried serving");
    alive.kill();
    assert.equal(readFileSync(join(root, ".t3/userdata/environment-id"), "utf8"), "base-environment");
    assert.equal(readFileSync(join(root, ".t3/rlocal-opened-for"), "utf8"), base.sandboxId);
    // No server: the carried id is removed, once.
    assert.equal(run(fork), "__carried removed");
    assert.equal(existsSync(join(root, ".t3/userdata/environment-id")), false);
    assert.equal(readFileSync(join(root, ".t3/rlocal-opened-for"), "utf8"), fork.sandboxId);
    // The host then writes the fork's own id; a second open leaves it.
    writeFileSync(join(root, ".t3/userdata/environment-id"), "fork-environment");
    assert.equal(run(fork), "__carried own");
    assert.equal(readFileSync(join(root, ".t3/userdata/environment-id"), "utf8"), "fork-environment");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const said = (carried: string) => describeCarried(parsePrepared(`__guard present\n__agents claude \n__login ok\n__deps present\n__server loads\n__registered claude\n__note written\n__host warm\n__serving none\n__carried ${carried}\n__repo yes\n__open_done\n`)!);
  assert.match(said("removed"), /^ {2}done {2}This is a fork: its disk is a copy of the base's, the host's own state \(~\/\.t3: its threads, and the base's environment id\) included\. The carried environment id was removed, before any host's server ran here, so the host takes this fork for a new environment and not for the base\.[^\n]*NOT settled by this tool/);
  assert.match(said("serving"), /^ {2}NOT DONE {2}This is a fork[^\n]*A host's server is ALREADY RUNNING here on that carried state, so the carried environment id was left alone/);
  assert.match(said("own"), /this fork was opened before/);
  assert.equal(said("none"), "");
  assert.equal(describeCarried(parsePrepared("__guard present\n__login ok\n__repo yes\n__open_done\n")!), "", "not a fork: no line");
  assert.match(describeOpen(fork, parsePrepared(`__guard present\n__agents claude \n__login ok\n__deps present\n__server loads\n__registered claude\n__note written\n__host warm\n__serving none\n__carried removed\n__repo yes\n__open_done\n`)!, { ms: 1 }), /\n {2}done {2}This is a fork/);
});

