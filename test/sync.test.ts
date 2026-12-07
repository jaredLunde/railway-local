import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildVariables } from "../src/build.ts";
import { classify, classifyChange, diffApplied, redeploys } from "../src/diff.ts";
import { dropSeedRefs, makeSeed, secretUntracked } from "../src/seed.ts";
import { affectsStack, classifyPaths, createIgnore, excludedBy, manifestDigest, manifestOf, neverPart, parseGitignore, secretFile } from "../src/sync.ts";
import { appliedLine, describeApplied, editInFlight, failureOf, followName, followingLines } from "../src/watch.ts";
import type { FollowStatus } from "../src/watch.ts";

// Following the working tree (src/sync.ts, src/watch.ts) and doing the right
// amount of work per change (src/build.ts, src/diff.ts): the parts that are
// decisions, tested without Docker.

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "rlocal-sync-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

// ---- ignore rules ------------------------------------------------------------

test("rlocal's state, dependencies, build output and editor droppings are never part of the project", () => {
  for (const path of [".railway/local", ".railway/local/state.json", "node_modules/x/index.js", "apps/api/node_modules/y.js", ".git/HEAD", "apps/web/.next/cache/a", "apps/web/dist/app.js", "__pycache__/m.pyc", ".venv/bin/python", "apps/api/src/index.ts~", "apps/api/src/.index.ts.swp", "apps/api/src/4913", "apps/api/.#index.ts", "apps/api/#index.ts#", ".DS_Store", "apps/api/src/index.ts.tmp-4242", ".rlocal-sync", ".claude/settings.json", ".mcp.json"]) {
    assert.equal(neverPart(path), true, path);
  }
  for (const path of [".railway/railway.ts", ".railway/local.env", ".railway/functions/hello.ts", "apps/api/src/index.ts", "apps/api/package.json", "distribution/readme.md", "localfile", "apps/api/src/build/x.ts"]) {
    assert.equal(neverPart(path), false, path);
  }
});

test("files that hold secrets by name are recognised, and committed templates are not", () => {
  for (const path of [".env", ".env.local", ".env.production", "apps/api/.env", "apps/api/.env.development.local", ".railway/local.env", "prod.env", ".envrc", "certs/server.pem", "certs/server.key", "id_rsa", "deploy/id_ed25519", ".netrc", ".pgpass", "gcp/service-account-prod.json", "credentials.json", "home/.aws/credentials", "keys/store.p12"]) {
    assert.equal(secretFile(path), true, path);
  }
  for (const path of [".env.example", "apps/api/.env.sample", ".env.template", "environment.ts", "src/env.ts", "src/keyboard.ts", "docs/keys.md", "package.json", "apps/api/src/index.ts"]) {
    assert.equal(secretFile(path), false, path);
  }
});

test(".gitignore: basenames, anchors, directories, globs, double stars and negation, with git's semantics", () => {
  const ignored = createIgnore("/x", {
    read: path =>
      ({
        ".gitignore": "# comment\n*.log\n/build\ntmp/\ndocs/**/*.pdf\n!keep.log\n**/generated\nfoo/bar.txt\nsecret-[0-9].txt\n",
        "apps/api/.gitignore": "local-only.ts\n!important.log\n/out\n",
      })[path],
  });
  assert.equal(ignored("a.log"), true);
  assert.equal(ignored("deep/down/a.log"), true);
  assert.equal(ignored("keep.log"), false, "negated");
  assert.equal(ignored("build", true), true);
  assert.equal(ignored("build/x.js"), true, "below an ignored directory");
  assert.equal(ignored("src/build/x.js"), false, "/build is anchored at the top");
  assert.equal(ignored("tmp"), false, "tmp/ names a directory, not a file");
  assert.equal(ignored("tmp", true), true);
  assert.equal(ignored("a/tmp/file"), true);
  assert.equal(ignored("docs/a/b/c.pdf"), true);
  assert.equal(ignored("docs/c.pdf"), true, "**/ matches zero directories");
  assert.equal(ignored("other/c.pdf"), false);
  assert.equal(ignored("x/y/generated/z.ts"), true);
  assert.equal(ignored("foo/bar.txt"), true);
  assert.equal(ignored("a/foo/bar.txt"), false, "a pattern with a slash is anchored");
  assert.equal(ignored("secret-7.txt"), true);
  assert.equal(ignored("secret-x.txt"), false);
  // A nested .gitignore applies below its own directory, and can re-include.
  assert.equal(ignored("apps/api/local-only.ts"), true);
  assert.equal(ignored("apps/web/local-only.ts"), false);
  assert.equal(ignored("apps/api/important.log"), false, "re-included by the nested file");
  assert.equal(ignored("apps/api/out/x"), true);
  assert.equal(ignored("apps/api/src/out/x"), false);
  assert.equal(parseGitignore("  \n#x\n\n").length, 0);
});

test("a watcher never loops on its own output: state, dependencies and ignored files are left out however they are asked about", () => {
  const ignored = createIgnore("/x", { read: path => (path === ".gitignore" ? "generated/\n*.sqlite\n.railway/local.env\n" : undefined), keep: [".railway/local.env"] });
  for (const path of [".railway/local/events.ndjson", ".railway/local/router/site/_rlocal/state.json", ".railway/local/build/api.log", "node_modules/.package-lock.json", "generated/client.ts", "data/dev.sqlite", "apps/api/src/index.ts~"]) assert.equal(ignored(path), true, path);
  assert.equal(ignored(".railway/railway.ts"), false);
  assert.equal(ignored("apps/api/src/index.ts"), false);
  // rlocal reads .railway/local.env itself: on this machine it is followed even though the project ignores it.
  assert.equal(ignored(".railway/local.env"), false);
});

test("what is sent to a sandbox never includes a secret file, an ignored file or rlocal's state", () => {
  const root = tree({
    ".gitignore": "ignored-dir/\n*.secret-notes\n",
    ".railway/railway.ts": "export default 1",
    ".railway/local.env": "db.POSTGRES_PASSWORD=hunter2\n",
    ".railway/local/state.json": '{"secrets":{"db.POSTGRES_PASSWORD":"hunter2"}}',
    ".env": "STRIPE_KEY=sk_live_x\n",
    ".env.example": "STRIPE_KEY=\n",
    "apps/api/.env.local": "TOKEN=abc\n",
    "apps/api/src/index.ts": "console.log(1)\n",
    "apps/api/certs/dev.pem": "-----BEGIN PRIVATE KEY-----\n",
    "apps/api/node_modules/dep/index.js": "x",
    "ignored-dir/big.bin": "x",
    "notes.secret-notes": "x",
    ".mcp.json": "{}",
    ".claude/settings.local.json": "{}",
  });
  try {
    const shipped = Object.keys(manifestOf(root, createIgnore(root, { secrets: true, patterns: ["node_modules", "./.git", ".railway/local", "./.mcp.json", "./.claude"] }))).sort();
    assert.deepEqual(shipped, [".env.example", ".gitignore", ".railway/railway.ts", "apps/api/src/index.ts"]);
    // The same tree as this machine's follower sees it: local.env counts here, the rest of the rules hold.
    const local = Object.keys(manifestOf(root, createIgnore(root, { keep: [".railway/local.env"] }))).sort();
    assert.ok(local.includes(".railway/local.env") && local.includes(".env") && !local.some(path => path.startsWith(".railway/local/") || path.includes("node_modules") || path.startsWith("ignored-dir")));
    // On the workspace path what is sent to a sandbox is the SEED (src/seed.ts), not a tree: the same files as a
    // repository with one commit and the rest uncommitted, and the bundle read back in a repository of its own.
    const git = (cwd: string, ...args: string[]): string => {
      const ran = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
      assert.equal(ran.status, 0, `git ${args.join(" ")}: ${ran.stderr}`);
      return ran.stdout;
    };
    git(root, "init", "-q", "-b", "main");
    git(root, "add", ".gitignore", ".railway/railway.ts");
    git(root, "commit", "-q", "-m", "first");
    const seed = makeSeed(root);
    const far = mkdtempSync(join(tmpdir(), "rlocal-seed-read-"));
    try {
      git(far, "init", "-q");
      git(far, "fetch", "-q", seed.file, seed.refs.work);
      const carried = git(far, "ls-tree", "-r", "--name-only", "FETCH_HEAD").split("\n").filter(Boolean).sort();
      assert.deepEqual(carried, [".env.example", ".gitignore", ".railway/railway.ts", "apps/api/src/index.ts"]);
      // Each secret file is one by the seed's own rule, is named as left out, and is not in the bundle.
      const secrets = [".env", ".railway/local.env", "apps/api/.env.local", "apps/api/certs/dev.pem"];
      for (const path of secrets) assert.ok(secretUntracked(root, path) && !carried.includes(path), path);
      assert.deepEqual(seed.leftOut, [...secrets].sort());
      // An ignored file, rlocal's state and the agent's configuration are not secrets by name, and do not travel either.
      assert.ok(!carried.some(path => path.startsWith(".railway/local/") || path.includes("node_modules") || path.startsWith("ignored-dir") || path.endsWith(".secret-notes") || path === ".mcp.json" || path.startsWith(".claude/")));
      assert.equal(spawnSync("git", ["grep", "-c", "-e", "hunter2", "-e", "sk_live_x", "-e", "TOKEN=abc", "-e", "PRIVATE KEY", "FETCH_HEAD"], { cwd: far, encoding: "utf8" }).stdout, "");
    } finally {
      dropSeedRefs(root, seed.refs);
      seed.dispose();
      rmSync(far, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tar-style exclusion patterns keep meaning what src/sandbox.ts means by them", () => {
  assert.equal(excludedBy(".git/HEAD", ["./.git"]), true);
  assert.equal(excludedBy("apps/.git/HEAD", ["./.git"]), false);
  assert.equal(excludedBy("apps/api/node_modules/x", ["node_modules"]), true);
  assert.equal(excludedBy("apps/.railway/local/x", [".railway/local"]), true);
  assert.equal(excludedBy(".railway/local.env", [".railway/local"]), false);
});

// ---- manifests ---------------------------------------------------------------

test("a manifest fingerprints content, mode and links; the digest is order-independent", () => {
  const root = tree({ "a.txt": "one", "dir/b.txt": "two" });
  try {
    symlinkSync("a.txt", join(root, "link"));
    const ignored = createIgnore(root);
    const first = manifestOf(root, ignored);
    assert.deepEqual(Object.keys(first).sort(), ["a.txt", "dir/b.txt", "link"]);
    assert.match(first["a.txt"]!, /^644:[0-9a-f]{40}$/);
    assert.equal(first.link, "link:a.txt");
    chmodSync(join(root, "a.txt"), 0o755);
    assert.notEqual(manifestOf(root, ignored)["a.txt"], first["a.txt"], "a mode change is a change");
    assert.equal(manifestDigest({ a: "1", b: "2" }), manifestDigest({ b: "2", a: "1" }));
    assert.notEqual(manifestDigest({ a: "1" }), manifestDigest({ a: "2" }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a save that leaves the content as it was is not a change; the stat cache does not hide a real one", () => {
  const root = tree({ "src/app.ts": "version one\n" });
  try {
    const ignored = createIgnore(root);
    const cache = new Map();
    const before = manifestOf(root, ignored, { cache });
    writeFileSync(join(root, "src/app.ts"), "version one\n");
    utimesSync(join(root, "src/app.ts"), new Date(), new Date(Date.now() + 5000));
    assert.deepEqual(manifestOf(root, ignored, { cache }), before);
    writeFileSync(join(root, "src/app.ts"), "version two\n");
    utimesSync(join(root, "src/app.ts"), new Date(), new Date(Date.now() + 9000));
    assert.notEqual(manifestOf(root, ignored, { cache })["src/app.ts"], before["src/app.ts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- what a changed path can affect --------------------------------------------

test("changed paths are sorted into the IaC file, each service's source, and the rest", () => {
  const scope = { iac: ".railway", contexts: { api: "apps/api", web: "apps/web", worker: "apps/worker" } };
  const changed = classifyPaths([".railway/railway.ts", "apps/api/src/index.ts", "apps/api/package.json", "apps/web/index.html", "README.md", "apps/apiary/x.ts", ".railway/functions/hello.ts"], scope);
  assert.deepEqual(changed.iac, [".railway/functions/hello.ts", ".railway/railway.ts"]);
  assert.deepEqual(changed.services, { api: ["apps/api/package.json", "apps/api/src/index.ts"], web: ["apps/web/index.html"] });
  assert.deepEqual(changed.other, ["README.md", "apps/apiary/x.ts"], "a sibling directory with the same prefix is not the service");
  assert.equal(affectsStack(changed), true);
  assert.equal(affectsStack(classifyPaths(["README.md", "docs/x.md"], scope)), false, "nothing is applied for a file no service is made from");
  // A service built from the root is made from everything.
  assert.deepEqual(Object.keys(classifyPaths(["README.md"], { iac: ".railway", contexts: { app: "" } }).services), ["app"]);
});

// ---- what a change costs ------------------------------------------------------

const service = (overrides: Record<string, unknown> = {}) => ({ image: "rlocal/p-api:aaa", environment: { A: "1" }, entrypoint: ["/bin/sh", "-c", "run"], restart: "always", ...overrides });

test("a variable-only change is classified as variables: restart, no rebuild", () => {
  const applied = { api: service(), db: service({ image: "postgres:18" }) };
  const added = diffApplied(applied, { ...applied, api: service({ environment: { A: "1", B: "2" } }) });
  assert.deepEqual(added.find(change => change.service === "api")!.fields, ["+B"]);
  assert.equal(classifyChange(added.find(change => change.service === "api")!), "variables");
  assert.deepEqual(classify(added), { kind: "variables", added: [], removed: [], rebuilt: [], restarted: ["api"] });
  const changedAndRemoved = diffApplied({ api: service({ environment: { A: "1", B: "2" } }) }, { api: service({ environment: { A: "9" } }) });
  assert.equal(classifyChange(changedAndRemoved[0]!), "variables");
  assert.equal(classify(diffApplied(applied, applied)).kind, "none");
});

test("start command, healthcheck and replicas are settings: restart or scale, no rebuild", () => {
  const applied = { api: service() };
  for (const next of [service({ entrypoint: ["/bin/sh", "-c", "other"] }), service({ healthcheck: { test: ["CMD", "x"] } }), service({ deploy: { replicas: 2 } })]) {
    const changes = diffApplied(applied, { api: next });
    assert.equal(classifyChange(changes[0]!), "settings", changes[0]!.fields.join(","));
    assert.deepEqual(classify(changes), { kind: "settings", added: [], removed: [], rebuilt: [], restarted: ["api"] });
  }
});

test("a different image is source; a service that comes or goes is structure", () => {
  const applied = { api: service(), "api-predeploy": service({ entrypoint: ["/bin/sh", "-c", "migrate"] }), db: service({ image: "postgres:18" }) };
  const rebuilt = diffApplied(applied, { ...applied, api: service({ image: "rlocal/p-api:bbb", environment: { A: "1", B: "2" } }), "api-predeploy": service({ image: "rlocal/p-api:bbb", entrypoint: ["/bin/sh", "-c", "migrate"] }) });
  assert.deepEqual(classify(rebuilt), { kind: "source", added: [], removed: [], rebuilt: ["api"], restarted: [] });
  const added = diffApplied(applied, { ...applied, extra: service({ image: "busybox:1.36" }) });
  assert.deepEqual(classify(added), { kind: "structure", added: ["extra"], removed: [], rebuilt: [], restarted: [] });
  const { db: _db, ...withoutDb } = applied;
  assert.deepEqual(classify(diffApplied(applied, withoutDb)), { kind: "structure", added: [], removed: ["db"], rebuilt: [], restarted: [] });
  // A pre-deploy command that appears on a service that stays is a setting of that service, not a new service.
  const { "api-predeploy": _pre, ...noPre } = applied;
  assert.deepEqual(classify(diffApplied(noPre, applied)), { kind: "settings", added: [], removed: [], rebuilt: [], restarted: ["api"] });
});

test("pre-deploy runs for a new deployment of the service, and never because a neighbour changed", () => {
  const applied = { api: service(), db: service({ image: "postgres:18" }) };
  const of = (next: Record<string, unknown>, name = "api") => diffApplied(applied, { ...applied, api: next }).find(change => change.service === name)!;
  for (const next of [service({ environment: { A: "2" } }), service({ image: "rlocal/p-api:bbb" }), service({ entrypoint: ["/bin/sh", "-c", "other"] }), service({ healthcheck: { test: ["CMD", "x"] } }), service({ deploy: { replicas: 3 } })]) {
    assert.equal(redeploys(of(next)), true, JSON.stringify(of(next).fields));
    assert.equal(redeploys(of(next, "db")), false, "the database beside it is not redeployed");
  }
  assert.equal(redeploys(of(service())), false, "nothing changed");
  assert.equal(redeploys(diffApplied({}, { api: service() })[0]!), true, "a new service");
  assert.equal(redeploys(diffApplied(applied, { api: service() }).find(change => change.service === "db")!), false, "a removed service");
});

test("which variables a build reads: a Dockerfile's ARGs; for Railpack, builder settings and what a build step can see", () => {
  const all = ["DATABASE_URL", "SYNC_PROBE", "NODE_ENV", "RAILPACK_NODE_VERSION", "NPM_TOKEN", "VITE_API_URL", "API_KEY", "GIT_SHA"];
  assert.deepEqual(buildVariables({ builder: "dockerfile" }, all, { Dockerfile: "FROM node\nARG GIT_SHA\n  arg API_KEY=default\nRUN echo $DATABASE_URL\n" }), ["API_KEY", "GIT_SHA"]);
  // An interpreted service with no build step reads its variables when it runs: a new one is not a build input.
  assert.deepEqual(buildVariables({ builder: "railpack" }, all, { "package.json": '{"scripts":{"start":"bun run src/index.ts"}}', "src/index.ts": "process.env.DATABASE_URL; process.env.SYNC_PROBE; import.meta.env.VITE_API_URL" }), ["NODE_ENV", "NPM_TOKEN", "RAILPACK_NODE_VERSION"]);
  // With a build step, a variable its source names may be inlined by the bundler: it is one.
  assert.deepEqual(buildVariables({ builder: "railpack" }, all, { "package.json": '{"scripts":{"build":"vite build"}}', "src/main.ts": "fetch(import.meta.env.VITE_API_URL)" }), ["NODE_ENV", "NPM_TOKEN", "RAILPACK_NODE_VERSION", "VITE_API_URL"]);
  // Named by the build command or an install script.
  assert.deepEqual(buildVariables({ builder: "railpack", buildCommand: "echo $GIT_SHA > version.txt" }, ["GIT_SHA", "SYNC_PROBE"], {}), ["GIT_SHA"]);
  assert.deepEqual(buildVariables({ builder: "railpack" }, ["API_KEY", "API_KEY_2"], { "package.json": '{"scripts":{"postinstall":"node setup.js --key $API_KEY_2"}}' }), ["API_KEY_2"], "whole names only");
});

// ---- what the follower says -----------------------------------------------------

const status = (overrides: Partial<FollowStatus & { alive: boolean }> = {}): FollowStatus & { alive: boolean } => ({ v: 1, pid: 1, mode: "local", options: { root: "/p" }, slug: "p", startedAt: "2026-12-04T10:00:00.000Z", state: "watching", applies: 0, unchanged: 0, watching: [".railway", "apps/api"], alive: true, ...overrides });

test("status says it is following, what the last change did, and when a change failed that the last good version still serves", () => {
  assert.match(followingLines(status())[0]!, /^Following \.railway, apps\/api into this machine; no change since /);
  const good = followingLines(status({ applies: 1, lastGoodAt: "2026-12-04T10:01:00.000Z", last: { at: "2026-12-04T10:01:00.000Z", ok: true, ms: 2100, what: ".railway/railway.ts", files: [".railway/railway.ts"], applied: { kind: "variables", added: [], removed: [], rebuilt: [], restarted: ["api"] } } }));
  assert.match(good[1]!, /^Last change applied .*: \.railway\/railway\.ts -> api restarted, no rebuild \(2\.1s\)\.$/);
  const bad = followingLines(status({ applies: 2, lastGoodAt: "2026-12-04T10:01:00.000Z", last: { at: "2026-12-04T10:02:00.000Z", ok: false, ms: 400, what: ".railway/railway.ts", files: [".railway/railway.ts"], error: "Could not evaluate /p/.railway/railway.ts:\nSyntaxError: Unexpected token" } }));
  assert.match(bad[1]!, /^Last change FAILED .*Could not evaluate/);
  assert.match(bad[2]!, /^Still serving the last good version \(applied /);
  assert.match(followingLines(status({ alive: false, state: "stopped", stoppedBecause: "rlocal down" }))[0]!, /^Not following: rlocal down\./);
  assert.match(followingLines(status({ mode: "sandbox", options: { root: "/p", sandbox: { target: "raildev" } } }))[0]!, /into the raildev sandbox/);
  assert.deepEqual(followingLines(undefined), []);
  assert.equal(describeApplied({ kind: "structure", added: ["extra"], removed: [], rebuilt: ["api"], restarted: [] }), "extra added; api rebuilt");
  assert.equal(describeApplied({ kind: "none", added: [], removed: [], rebuilt: [], restarted: [] }), "nothing to replace");
});

test("one follower per project and place; the apply's result travels as one line of data; a failure keeps its error", () => {
  assert.equal(followName(), "follow");
  assert.equal(followName({ target: "raildev" }), "follow.sandbox-raildev");
  assert.equal(followName({ target: "raildev", box: "fix-2" }), "follow.sandbox-raildev.fix-2");
  assert.equal(followName({ target: "raildev", box: "base" }), "follow.sandbox-raildev");
  assert.match(appliedLine({ kind: "variables", added: [], removed: [], rebuilt: [], restarted: ["api"] }), /^@applied \{"kind":"variables"/);
  const failed = failureOf("  ✓  db  accepting connections\nerror Could not evaluate /p/.railway/railway.ts:\nSyntaxError: Unexpected token '}'\n    at compile\n");
  assert.match(failed, /^Could not evaluate/);
  assert.ok(!failed.includes("accepting connections"));
});

test("a result that reads the running code says so while a saved edit is not yet what runs", () => {
  // Seen in a real thread: the agent saved a fix, asked the route 10 s later, read the old 500 and started the slice again.
  assert.equal(editInFlight(status()), "");
  assert.equal(editInFlight(undefined), "");
  const applying = editInFlight(status({ state: "applying" }), "railway_up");
  assert.match(applying, /^NOT YET THE CODE YOU SAVED: an edit is being applied right now/);
  assert.match(applying, /Do not call railway_up for this: ask for status until it says "Last change applied"/);
  const failed = editInFlight(status({ applies: 1, last: { at: "2026-12-04T10:02:00.000Z", ok: false, ms: 400, what: "api source (apps/api/src/index.ts)", files: ["apps/api/src/index.ts"], error: "build failed: Could not resolve ./x\nmore" } }));
  assert.match(failed, /^NOT THE CODE YOU SAVED: the last edit FAILED to apply \(api source \(apps\/api\/src\/index\.ts\): build failed: Could not resolve \.\/x\)\. What follows comes from the last good version/);
  assert.equal(editInFlight(status({ applies: 1, last: { at: "2026-12-04T10:02:00.000Z", ok: true, ms: 400, what: "x", files: ["x"] } })), "");
  // A follower that is gone says nothing here: status already says "Not following".
  assert.equal(editInFlight(status({ alive: false, state: "applying" })), "");
});
