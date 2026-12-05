// W23, the client half: railway_ship against real git. A bare repository stands for the hosting site, a clone with
// a dirty working tree and staged changes for the user's repository, and the verified commit is in that clone only
// as an object under refs/remotes/rlocal-abcd1234/<branch>, as an export leaves it. No network, no gh: gh is a
// stand-in that records its arguments and, where a test needs it, does to the bare repository what the site would.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MERGED, NOT_MERGED, SQUASHED, afterMerge, prAddress, predictMerge, ship, userGh } from "../../mcp/ship.ts";
import type { Gh, Verified } from "../../mcp/ship.ts";

// The machine's own git configuration (signing, hooks, templates) stays out of the test.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
});

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

interface World {
  root: string;
  remote: string;
  user: string;
  sandbox: string;
  other: string;
  verified: Verified;
  /** Somebody else pushes a commit to main on the remote. Returns the new head. */
  moveBase: (file: string, content: string) => string;
  remoteHead: (branch: string) => string;
  hookRan: () => boolean;
}

/** `also`: a change the sandbox makes besides its own, to set up a base that moves to exactly what was verified. */
function world(also?: { file: string; content: string }): World {
  const root = mkdtempSync(join(tmpdir(), "rlocal-ship-"));
  const [remote, user, sandbox, other] = ["remote.git", "user", "sandbox", "other"].map(name => join(root, name));
  sh(root, "init", "--quiet", "--bare", "-b", "main", remote);
  sh(root, "clone", "--quiet", remote, other);
  writeFileSync(join(other, "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(other, "b.txt"), "alpha\n");
  sh(other, "add", "-A");
  sh(other, "commit", "--quiet", "-m", "base");
  sh(other, "push", "--quiet", "origin", "HEAD:main");
  sh(root, "clone", "--quiet", remote, user);
  sh(root, "clone", "--quiet", remote, sandbox);

  // The sandbox's work, verified by a check that is not this module's business.
  sh(sandbox, "checkout", "--quiet", "-b", "feature");
  writeFileSync(join(sandbox, "a.txt"), "one\nTWO\nthree\n");
  if (also) writeFileSync(join(sandbox, also.file), also.content);
  sh(sandbox, "commit", "--quiet", "-am", "feature");
  const verified = { commit: sh(sandbox, "rev-parse", "HEAD"), tree: sh(sandbox, "rev-parse", "HEAD^{tree}"), base: sh(sandbox, "rev-parse", "HEAD~1") };

  // The export: an object under a ref, never checked out.
  sh(user, "fetch", "--quiet", "--no-tags", sandbox, "+refs/heads/feature:refs/remotes/rlocal-abcd1234/feature");

  // The user's own state: a branch of their own, a staged file, an unstaged edit, an untracked file.
  sh(user, "checkout", "--quiet", "-b", "mywork");
  writeFileSync(join(user, "staged.txt"), "staged\n");
  sh(user, "add", "staged.txt");
  writeFileSync(join(user, "b.txt"), "alpha\nmine, not committed\n");
  writeFileSync(join(user, "untracked.txt"), "untracked\n");
  // Their hooks: one that would stop any push, one that would see any ref this tool writes.
  const marker = join(root, "hook-ran");
  mkdirSync(join(user, ".git", "hooks"), { recursive: true });
  writeFileSync(join(user, ".git", "hooks", "pre-push"), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
  writeFileSync(join(user, ".git", "hooks", "reference-transaction"), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });

  return {
    root, remote, user, sandbox, other, verified,
    moveBase(file, content) {
      sh(other, "fetch", "--quiet", "origin");
      sh(other, "checkout", "--quiet", "--detach", "origin/main");
      writeFileSync(join(other, file), content);
      sh(other, "add", "-A");
      sh(other, "commit", "--quiet", "-m", `somebody else: ${file}`);
      sh(other, "push", "--quiet", "origin", "HEAD:main");
      return sh(other, "rev-parse", "HEAD");
    },
    remoteHead: branch => sh(remote, "rev-parse", "--verify", `refs/heads/${branch}`),
    hookRan: () => existsSync(marker),
  };
}

/** Everything of the user's that ship must leave byte-identical. The index is hashed where no git command of the test's own can have rewritten it. */
function userState(w: World, when: "before" | "after") {
  const index = () => createHash("sha256").update(readFileSync(join(w.user, ".git", "index"))).digest("hex");
  const first = when === "after" ? index() : "";
  const state = {
    status: sh(w.user, "--no-optional-locks", "status", "--porcelain=v2", "--branch"),
    head: sh(w.user, "rev-parse", "HEAD"),
    branch: sh(w.user, "symbolic-ref", "HEAD"),
    tree: sh(w.user, "write-tree"),
    // Every ref but the remote-tracking ones of the remote pushed to, which a push moves as any `git push` does.
    refs: sh(w.user, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter(line => !line.startsWith("refs/remotes/origin/")).join("\n"),
    fetchHead: existsSync(join(w.user, ".git", "FETCH_HEAD")) ? readFileSync(join(w.user, ".git", "FETCH_HEAD"), "utf8") : "",
    files: readdirSync(w.user).filter(name => name !== ".git").sort().map(name => `${name}=${readFileSync(join(w.user, name), "utf8")}`).join("|"),
    hookRan: w.hookRan(),
  };
  return { ...state, index: when === "after" ? first : index() };
}

/** Runs the body in a fresh world and asserts, whatever it did, that the user's repository state is as it was. */
function scene(name: string, body: (w: World) => Promise<void>, also?: { file: string; content: string }) {
  test(name, async () => {
    const w = world(also);
    try {
      const before = userState(w, "before");
      assert.equal(before.branch, "refs/heads/mywork");
      assert.match(before.status, /staged\.txt/);
      assert.equal(before.hookRan, false);
      await body(w);
      assert.deepEqual(userState(w, "after"), before, "the user's HEAD, branch, index, refs and files are as they were");
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });
}

const yes = async () => true;
const base = (w: World) => ({ repo: w.user, verified: w.verified, branch: "feature" });
/** A gh that knows one open pull request and records what it was asked. */
function fakeGh(calls: string[][], onMerge?: () => void): Gh {
  return args => {
    calls.push(args);
    if (args[1] === "view") return { status: 0, stdout: JSON.stringify({ url: "https://github.com/acme/app/pull/7", state: "OPEN", baseRefName: "main" }), stderr: "" };
    if (args[1] === "merge") onMerge?.();
    return { status: 0, stdout: "", stderr: "" };
  };
}
/** What the site's "create a merge commit" does, in the bare repository. */
function siteMerge(w: World, branch = "feature") {
  const tree = sh(w.remote, "merge-tree", "--write-tree", "main", branch);
  sh(w.remote, "update-ref", "refs/heads/main", sh(w.remote, "commit-tree", tree, "-p", "main", "-p", branch, "-m", "Merge pull request"));
}

// ---- 1. what may be pushed ---------------------------------------------------------------------------------

scene("W23: a commit that is not in the repository is refused as not exported yet, and nothing is pushed", async w => {
  const result = await ship({ ...base(w), verified: { ...w.verified, commit: "1".repeat(40) }, merge: true, confirm: yes });
  assert.equal(result.isError, true);
  assert.match(result.text, /^Nothing was pushed: .*not exported yet/);
  assert.equal(result.pushed, undefined);
  assert.equal(sh(w.remote, "for-each-ref", "refs/heads/feature"), "");
});

scene("W23: a commit whose tree is not the verified tree is refused, and nothing is pushed", async w => {
  const result = await ship({ ...base(w), verified: { ...w.verified, tree: sh(w.user, "rev-parse", `${w.verified.base}^{tree}`) } });
  assert.equal(result.isError, true);
  assert.match(result.text, /^Nothing was pushed: the commit's tree is not the verified tree/);
  assert.equal(sh(w.remote, "for-each-ref", "refs/heads/feature"), "");
});

scene("W23: a branch that is the merge target, a name that is no branch, and a short commit id are refused before any push", async w => {
  for (const input of [{ ...base(w), branch: "main" }, { ...base(w), branch: "--force" }, { ...base(w), verified: { ...w.verified, commit: w.verified.commit.slice(0, 12) } }]) {
    const result = await ship(input);
    assert.equal(result.isError, true);
    assert.match(result.text, /^Nothing was pushed: /);
  }
  assert.equal(w.remoteHead("main"), w.verified.base);
  assert.equal(sh(w.remote, "for-each-ref", "--format=%(refname)"), "refs/heads/main");
});

// ---- 2. the push ---------------------------------------------------------------------------------------------

scene("W23: the remote's branch tip equals the verified commit after push; the user's HEAD, branch, index and files are byte-identical and their hooks did not run", async w => {
  const result = await ship(base(w));
  assert.equal(result.isError, undefined);
  assert.equal(w.remoteHead("feature"), w.verified.commit);
  assert.equal(w.remoteHead("main"), w.verified.base, "a push merges nothing");
  assert.equal(result.text, `Pushed ${w.verified.commit.slice(0, 12)} to feature on origin: this is the verified commit. Your own branch, index and uncommitted changes were not touched.`);
  assert.deepEqual(result.pushed, { commit: w.verified.commit, branch: "feature", remote: "origin" });
  // Again: the same commit is already there, and that is not an error.
  assert.equal((await ship(base(w))).isError, undefined);
});

scene("W23: a remote branch that holds other commits is refused in words and never forced", async w => {
  sh(w.other, "checkout", "--quiet", "-b", "feature", "origin/main");
  writeFileSync(join(w.other, "c.txt"), "theirs\n");
  sh(w.other, "add", "-A");
  sh(w.other, "commit", "--quiet", "-m", "theirs");
  sh(w.other, "push", "--quiet", "origin", "feature");
  const theirs = w.remoteHead("feature");
  const result = await ship({ ...base(w), merge: true, confirm: yes });
  assert.equal(result.isError, true);
  assert.match(result.text, /^Nothing was pushed: feature on origin already holds commits that are not in the verified commit/);
  assert.ok(result.text.includes(theirs.slice(0, 12)) && result.text.includes("never forces"));
  assert.equal(w.remoteHead("feature"), theirs);
  assert.equal(w.remoteHead("main"), w.verified.base);
});

test("W23: the remote is origin, else the only remote, else an error in words", async () => {
  const w = world();
  try {
    sh(w.user, "remote", "rename", "origin", "upstream");
    const only = await ship(base(w));
    assert.match(only.text, /^Pushed .* to feature on upstream: /);
    assert.equal(w.remoteHead("feature"), w.verified.commit);
    // A second remote, and none of them origin: the tool does not guess.
    sh(w.user, "remote", "add", "fork", w.remote);
    const two = await ship({ ...base(w), branch: "second" });
    assert.equal(two.isError, true);
    assert.match(two.text, /no remote named origin and more than one other \(.*fork.*upstream.*\)/s);
    assert.match((await ship({ ...base(w), branch: "second", remote: "nowhere" })).text, /no remote named nowhere/);
    assert.equal((await ship({ ...base(w), branch: "second", remote: "fork" })).isError, undefined);
    assert.equal(w.remoteHead("second"), w.verified.commit);
    sh(w.user, "remote", "remove", "fork");
    sh(w.user, "remote", "remove", "upstream");
    assert.match((await ship({ ...base(w), branch: "third" })).text, /^Nothing was pushed: this repository has no remote to push to\.$/);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

// ---- 3 to 5. the merge ---------------------------------------------------------------------------------------

scene("W23: merge=true on an unmoved base, confirmed: the target becomes the verified commit and the record is the merged one", async w => {
  const asked: string[] = [];
  const result = await ship({ ...base(w), merge: true, confirm: async question => (asked.push(question), true) });
  assert.equal(result.isError, undefined);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /would produce the verified tree/);
  assert.equal(w.remoteHead("main"), w.verified.commit);
  assert.equal(result.merged, "merged");
  assert.equal(result.structured.record, MERGED);
  assert.deepEqual(result.text.split("\n").map(line => line.split(":")[0]), ["Pushed " + w.verified.commit.slice(0, 12) + " to feature on origin", "Merged"]);
  assert.equal(afterMerge(w.user, "origin", "main", w.verified), MERGED);
  // Shipped again: nothing is asked and nothing more is merged.
  const again = await ship({ ...base(w), merge: true, confirm: async () => assert.fail("asked again") });
  assert.match(again.text, /Already in main on origin: merged tree equals the verified tree/);
  assert.equal(w.remoteHead("main"), w.verified.commit);
});

scene("W23: a base that moved in another file between verification and merge=true is refused: nothing merged, the path named", async w => {
  const moved = w.moveBase("b.txt", "alpha\nbeta\n");
  const result = await ship({ ...base(w), merge: true, confirm: async () => assert.fail("a refused merge is not asked about") });
  assert.equal(result.isError, true);
  assert.equal(w.remoteHead("main"), moved, "the remote's target is unchanged");
  assert.equal(w.remoteHead("feature"), w.verified.commit, "the push stands");
  assert.match(result.text, /^Pushed /);
  assert.match(result.text, /NOT MERGED: the merged tree would not be the verified tree/);
  assert.ok(result.text.includes(`main moved from ${w.verified.base.slice(0, 8)} to ${moved.slice(0, 8)}`));
  assert.match(result.text, /these paths differ: b\.txt\./);
  assert.deepEqual(result.prediction?.differs, ["b.txt"]);
  assert.equal(result.merged, undefined);
  assert.equal(afterMerge(w.user, "origin", "main", w.verified), NOT_MERGED);
});

scene("W23: a base that moved on the same line between verification and merge=true is refused as a conflict: nothing merged, the path named", async w => {
  const moved = w.moveBase("a.txt", "one\ntwo, their way\nthree\n");
  const result = await ship({ ...base(w), merge: true, confirm: async () => assert.fail("a refused merge is not asked about") });
  assert.equal(result.isError, true);
  assert.equal(w.remoteHead("main"), moved);
  assert.match(result.text, /NOT MERGED: the merge would conflict/);
  assert.ok(result.text.includes(`main moved from ${w.verified.base.slice(0, 8)} to ${moved.slice(0, 8)}`));
  assert.match(result.text, /Conflicting paths: a\.txt\./);
  assert.equal(result.prediction?.mergedTree, undefined);
  assert.equal(result.merged, undefined);
});

for (const [how, confirm] of [["no way to ask", undefined], ["an answer of undefined", async () => undefined], ["a confirmation that fails", async () => { throw new Error("no terminal"); }]] as const) {
  scene(`W23: a client that cannot ask (${how}) prints the pull request's address and merges nothing`, async w => {
    const result = await ship({ ...base(w), merge: true, confirm });
    assert.equal(result.isError, undefined);
    assert.equal(w.remoteHead("main"), w.verified.base, "nothing merged");
    assert.equal(w.remoteHead("feature"), w.verified.commit);
    const [pushed, pull, merge, ...rest] = result.text.split("\n");
    assert.match(pushed, /^Pushed /);
    // The stand-in remote is a path, so the address is in words; the github form is the prAddress test below.
    assert.equal(pull, `Pull request: open a pull request from feature into main on ${w.remote}`);
    assert.match(merge, /^NOT MERGED: the merge needs the person's confirmation on their machine/);
    assert.deepEqual(rest, [], "and nothing more");
    // With gh and a pull request already open, the address is that pull request's.
    const withGh = await ship({ ...base(w), merge: true, confirm, gh: fakeGh([], () => assert.fail("the site was asked to merge")) });
    assert.equal(withGh.text.split("\n")[1], "Pull request: https://github.com/acme/app/pull/7");
    assert.equal(w.remoteHead("main"), w.verified.base);
  });
}

scene("W23: the person declines: not merged, and the words say they declined", async w => {
  const result = await ship({ ...base(w), merge: true, confirm: async () => false });
  assert.equal(result.isError, undefined);
  assert.equal(w.remoteHead("main"), w.verified.base);
  assert.match(result.text, /NOT MERGED: .*the person declined the merge on their machine/);
  assert.equal(result.merged, undefined);
});

scene("W23: a push that lands on the target between the prediction and the merge stops the merge, and the words say the target moved", async w => {
  let moved = "";
  const result = await ship({ ...base(w), merge: true, confirm: yes, afterPrediction: () => { moved = w.moveBase("b.txt", "alpha\nbeta\n"); } });
  assert.equal(result.isError, true);
  assert.notEqual(moved, "");
  assert.equal(w.remoteHead("main"), moved, "nothing was merged over the other push");
  assert.match(result.text, /NOT MERGED: main on origin moved after the merge was predicted/);
  assert.ok(result.text.includes(w.verified.base.slice(0, 8)));
  assert.equal(result.merged, undefined);
});

// The sandbox made the same change to b.txt that main then received: the base moved, to exactly what was verified.
const same = { file: "b.txt", content: "alpha\nbeta\n" };

scene("W23: a target that is not an ancestor but merges to the verified tree gets a merge commit of exactly that tree, made without a checkout", async w => {
  const moved = w.moveBase(same.file, same.content);
  const result = await ship({ ...base(w), merge: true, confirm: yes });
  assert.equal(result.isError, undefined);
  const tip = w.remoteHead("main");
  assert.equal(sh(w.remote, "rev-parse", `${tip}^{tree}`), w.verified.tree);
  assert.equal(sh(w.remote, "rev-parse", `${tip}^1`, `${tip}^2`), `${moved}\n${w.verified.commit}`);
  assert.equal(result.merged, "merged");
  assert.match(result.text, /Merged: the merged tree equals the verified tree\./);
}, same);

scene("W23: the merge commit is pinned too: a push between the prediction and the merge stops it", async w => {
  w.moveBase(same.file, same.content);
  let moved = "";
  const result = await ship({ ...base(w), merge: true, confirm: yes, afterPrediction: () => { moved = w.moveBase("c.txt", "later\n"); } });
  assert.equal(result.isError, true);
  assert.equal(w.remoteHead("main"), moved);
  assert.match(result.text, /NOT MERGED: main on origin moved after the merge was predicted/);
}, same);

scene("W23: no such target branch on the remote: pushed, not merged, said in words", async w => {
  const result = await ship({ ...base(w), merge: true, into: "release", confirm: yes });
  assert.equal(result.isError, true);
  assert.match(result.text, /^Pushed .*\nNOT MERGED: there is no branch release on origin\.$/);
});

test("W23: predictMerge says equal, different with the paths, or conflict with the paths, and writes nothing but objects", () => {
  const w = world();
  try {
    const before = userState(w, "before");
    assert.equal(predictMerge(w.user, w.verified.base, w.verified, "main").mergedTree, w.verified.tree);
    for (const [file, content, conflict] of [["b.txt", "alpha\nbeta\n", false], ["a.txt", "one\n2\nthree\n", true]] as const) {
      const moved = w.moveBase(file, content);
      // The test's own fetch of the moved base's objects; the hooks are the user's, and must not count against ship.
      sh(w.user, "-c", "core.hooksPath=/dev/null", "fetch", "--quiet", "--no-write-fetch-head", w.other, moved);
      const prediction = predictMerge(w.user, moved, w.verified, "main");
      assert.deepEqual(prediction.differs, conflict ? ["a.txt"] : ["b.txt"]);
      assert.equal(prediction.mergedTree === undefined, conflict);
      assert.deepEqual(prediction.target, { branch: "main", head: moved });
    }
    assert.deepEqual(userState(w, "after"), before);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

// ---- 6. the pull request -----------------------------------------------------------------------------------

scene("W23: pr=true with gh opens the pull request from the branch into the target and returns its URL", async w => {
  const calls: string[][] = [];
  const result = await ship({
    ...base(w), pr: true,
    gh: (args, cwd) => {
      calls.push(args);
      assert.equal(cwd, w.user);
      return args[1] === "view" ? { status: 1, stdout: "", stderr: "no pull requests found" } : { status: 0, stdout: "Creating pull request\nhttps://github.com/acme/app/pull/7\n", stderr: "" };
    },
  });
  assert.deepEqual(calls.at(-1), ["pr", "create", "--head", "feature", "--base", "main", "--fill"]);
  assert.equal(result.pr, "https://github.com/acme/app/pull/7");
  assert.equal(result.text.split("\n")[1], "Pull request: https://github.com/acme/app/pull/7");
  assert.equal(w.remoteHead("main"), w.verified.base);
  // One already open is returned, not opened twice.
  const again: string[][] = [];
  assert.equal((await ship({ ...base(w), pr: true, gh: fakeGh(again) })).pr, "https://github.com/acme/app/pull/7");
  assert.deepEqual(again.map(args => args[1]), ["view"]);
});

scene("W23: pr=true without gh, or with a gh that fails, prints where to open one", async w => {
  const none = await ship({ ...base(w), pr: true });
  assert.equal(none.pr, undefined);
  assert.equal(none.text.split("\n")[1], `Pull request: open a pull request from feature into main on ${w.remote}`);
  const missing = await ship({ ...base(w), pr: true, gh: () => undefined });
  assert.equal(missing.text, none.text);
  const failed = await ship({ ...base(w), pr: true, gh: () => ({ status: 1, stdout: "", stderr: "error: not logged in\n" }) });
  assert.match(failed.text, /open a pull request from feature into main on .* \(gh did not open one: error: not logged in\)/);
});

test("W23: the address to open a pull request is derived from a github remote in ssh and https form; another host gets words", () => {
  const compare = "https://github.com/acme/app/compare/main...rlocal/fix%231?expand=1";
  for (const url of ["git@github.com:acme/app.git", "https://github.com/acme/app.git", "https://github.com/acme/app", "https://token@github.com/acme/app.git", "ssh://git@github.com/acme/app.git", "ssh://git@github.com:22/acme/app"]) {
    assert.equal(prAddress(url, "main", "rlocal/fix#1").url, compare, url);
  }
  assert.deepEqual(prAddress("https://user:secret@gitlab.example.com/acme/app.git", "main", "feature"), { words: "open a pull request from feature into main on https://gitlab.example.com/acme/app.git" });
  assert.equal(prAddress("https://notgithub.com/acme/app.git", "main", "feature").url, undefined);
});

test("W23: without gh on the machine the runner says so by returning undefined", () => {
  const empty = mkdtempSync(join(tmpdir(), "rlocal-ship-nogh-"));
  try {
    assert.equal(userGh(["--version"], empty, { PATH: empty }), undefined);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

scene("W23: with gh and an open pull request the merge is asked of the site for the verified commit only", async w => {
  const calls: string[][] = [];
  const result = await ship({ ...base(w), merge: true, confirm: yes, gh: fakeGh(calls, () => siteMerge(w)) });
  assert.deepEqual(calls.at(-1), ["pr", "merge", "feature", "--merge", "--match-head-commit", w.verified.commit]);
  assert.equal(result.isError, undefined);
  assert.equal(result.merged, "merged");
  assert.equal(sh(w.remote, "rev-parse", "main^{tree}"), w.verified.tree);
  assert.match(result.text, /Merged: the merged tree equals the verified tree\./);
});

scene("W23: with gh, a target that moved before the site is asked stops the merge; the site is not asked", async w => {
  const calls: string[][] = [];
  const result = await ship({ ...base(w), merge: true, confirm: yes, gh: fakeGh(calls, () => assert.fail("the site was asked")), afterPrediction: () => void w.moveBase("b.txt", "alpha\nbeta\n") });
  assert.equal(result.isError, true);
  assert.match(result.text, /NOT MERGED: main on origin moved after the merge was predicted/);
  assert.ok(!calls.some(args => args[1] === "merge"));
});

scene("W23: with gh, a push that lands inside the site's own merge is not hidden: the record says not what was verified (r1)", async w => {
  let moved = "";
  const result = await ship({ ...base(w), merge: true, confirm: yes, gh: fakeGh([], () => { moved = w.moveBase("b.txt", "alpha\nbeta\n"); siteMerge(w); }) });
  assert.equal(result.isError, true);
  assert.equal(result.merged, undefined);
  assert.equal(result.structured.record, `not what was verified: the base moved from ${w.verified.base.slice(0, 8)} to ${moved.slice(0, 8)}`);
  assert.match(result.text, /MERGED BY THE HOSTING SITE, and not what was verified: the base moved from /);
});

scene("W23: a site that refuses the merge is reported, and nothing is merged", async w => {
  const result = await ship({ ...base(w), merge: true, confirm: yes, gh: args => (args[1] === "view" ? fakeGh([])(args, "") : { status: 1, stdout: "", stderr: "Pull request is not mergeable: head commit changed\n" }) });
  assert.equal(result.isError, true);
  assert.match(result.text, /NOT MERGED: the hosting site did not merge https:\/\/github\.com\/acme\/app\/pull\/7: Pull request is not mergeable: head commit changed\./);
  assert.equal(w.remoteHead("main"), w.verified.base);
});

// ---- 7. the record after a merge -----------------------------------------------------------------------------

scene("W23: the statement after a plain merge by the person on the site is the merged one, and later pushes do not change it", async w => {
  await ship(base(w));
  assert.equal(afterMerge(w.user, "origin", "main", w.verified), NOT_MERGED);
  siteMerge(w);
  assert.equal(afterMerge(w.user, "origin", "main", w.verified), MERGED);
  w.moveBase("c.txt", "later\n");
  w.moveBase("d.txt", "later still\n");
  assert.equal(afterMerge(w.user, "origin", "main", w.verified), MERGED);
  assert.equal(afterMerge(w.user, "origin", "nowhere", w.verified), NOT_MERGED);
});

scene("W23: the statement after a squash merge is the squashed one: a different commit, the same tree", async w => {
  await ship(base(w));
  sh(w.other, "fetch", "--quiet", "origin");
  sh(w.other, "checkout", "--quiet", "--detach", "origin/main");
  sh(w.other, "merge", "--quiet", "--squash", "origin/feature");
  sh(w.other, "commit", "--quiet", "-m", "feature (squashed)");
  sh(w.other, "push", "--quiet", "origin", "HEAD:main");
  assert.notEqual(w.remoteHead("main"), w.verified.commit);
  assert.equal(afterMerge(w.user, "origin", "main", w.verified), SQUASHED);
  assert.equal(SQUASHED, "squashed: a different commit, the same tree");
  w.moveBase("c.txt", "later\n");
  assert.equal(afterMerge(w.user, "origin", "main", w.verified), SQUASHED);
  // And ship says the same, asking nobody.
  const result = await ship({ ...base(w), merge: true, confirm: async () => assert.fail("asked") });
  assert.equal(result.merged, "squashed");
});

scene("W23: the statement after the person merged on a moved base is: not what was verified, the base moved from Y to Y'", async w => {
  await ship(base(w));
  const moved = w.moveBase("b.txt", "alpha\nbeta\n");
  assert.equal(afterMerge(w.user, "origin", "main", w.verified), NOT_MERGED);
  siteMerge(w);
  const statement = `not what was verified: the base moved from ${w.verified.base.slice(0, 8)} to ${moved.slice(0, 8)}`;
  assert.equal(afterMerge(w.user, "origin", "main", w.verified), statement);
  w.moveBase("c.txt", "later\n");
  assert.equal(afterMerge(w.user, "origin", "main", w.verified), statement);
  const result = await ship({ ...base(w), merge: true, confirm: async () => assert.fail("asked") });
  assert.equal(result.isError, true);
  assert.ok(result.text.includes(statement));
});

scene("W23: a squash onto a moved base is also not what was verified", async w => {
  await ship(base(w));
  const moved = w.moveBase("b.txt", "alpha\nbeta\n");
  sh(w.other, "fetch", "--quiet", "origin");
  sh(w.other, "merge", "--quiet", "--squash", "origin/feature");
  sh(w.other, "commit", "--quiet", "-m", "feature (squashed)");
  sh(w.other, "push", "--quiet", "origin", "HEAD:main");
  w.moveBase("c.txt", "later\n");
  assert.equal(afterMerge(w.user, "origin", "main", w.verified), `not what was verified: the base moved from ${w.verified.base.slice(0, 8)} to ${moved.slice(0, 8)}`);
});
