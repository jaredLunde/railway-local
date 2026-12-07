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
  // Only what the tools can do is offered: another branch name, or a sandbox started from a checkout that holds those commits.
  assert.match(result.text, /Ship to another branch name\. To build on those commits instead: no tool brings them into a running sandbox, so merge feature from origin into the work in your checkout on this machine and commit, start a sandbox from that checkout, railway_check, then ship\.$/);
  assert.doesNotMatch(result.text, /import/);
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
  assert.deepEqual(result.text.split("\n").map(line => line.split(":")[0]).slice(0, 4), ["Pushed " + w.verified.commit.slice(0, 12) + " to feature on origin", "Merged", "What the merge set off", "Tell the person these three things, in this order"]);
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

// ---- 6. what the merge set off (door B, S4 run 1: the merge deployed, and the result said nothing of it) ---------------

import { boundedSaid, describeAfterMerge, readDeployments, remoteLines, DEPLOY_APPEAR_MS, DEPLOY_EVERY_MS, DEPLOY_WAIT_MS, SAID_FIRST, SAID_LAST } from "../../mcp/ship.ts";
import type { AfterMerge } from "../../mcp/ship.ts";

/** A post-receive hook on the stand-in remote: what a deploy-on-merge prints inside the push. */
function deployHook(w: World, body: string) {
  mkdirSync(join(w.remote, "hooks"), { recursive: true });
  writeFileSync(join(w.remote, "hooks", "post-receive"), `#!/bin/sh\nwhile read old new ref; do\n  [ "$ref" = "refs/heads/main" ] || continue\n${body}\ndone\n`, { mode: 0o755 });
}

scene("ship: a merge whose push ran a deploy on the remote says so in the remote's own lines, the outcome last, and never that nothing was deployed", async w => {
  deployHook(w, `  echo "plan: 1 to add, 3 to change"\n  echo "SHIPPED $new: api in 83.9s, web in 47.6s; health 200"`);
  const result = await ship({ ...base(w), merge: true, confirm: yes });
  assert.equal(result.isError, undefined);
  assert.equal(result.merged, "merged");
  const text = result.text;
  assert.match(text, /Merged: the merged tree equals the verified tree\./);
  assert.match(text, /origin said during the push to main \(its own lines\):\n  plan: 1 to add, 3 to change\n  SHIPPED [0-9a-f]{40}: api in 83\.9s, web in 47\.6s; health 200/);
  assert.match(text, /What the merge set off: origin is a repository on this machine with a post-receive hook, which runs INSIDE a push to main: whatever it started had ended when the push returned/);
  assert.match(text, /that is the deployment this merge set off and how it ended/);
  assert.doesNotMatch(text, /nothing was deployed(?!")/i);
  const after = result.structured.after as AfterMerge;
  assert.deepEqual([after.via, after.hooks, after.tip], ["push", ["post-receive"], w.remoteHead("main")]);
  // Asked again: nothing more is merged or run, and the words say the hook ran nothing in this call.
  const again = await ship({ ...base(w), merge: true, confirm: yes });
  assert.match(again.text, /Already in main on origin: merged tree equals the verified tree\. Nothing more was merged\.\nWhat the merge set off: .*This call pushed nothing to main \(the work was already in\), so it ran nothing now/);
});

scene("ship: a remote on this machine with no receive hook ran nothing, and whether anything else deploys is said to be unknown", async w => {
  const result = await ship({ ...base(w), merge: true, confirm: yes });
  assert.equal(result.merged, "merged");
  assert.match(result.text, /What the merge set off: nothing on origin, which is a repository on this machine with no receive hook, so a push to it runs nothing\. Whether anything else deploys from main is UNKNOWN to this tool\. That is not "nothing was deployed"/);
  assert.deepEqual((result.structured.after as AfterMerge).hooks, []);
});

scene("ship: a hook that runs and prints nothing is not read as a deployment or as none", async w => {
  deployHook(w, "  :");
  const result = await ship({ ...base(w), merge: true, confirm: yes });
  assert.match(result.text, /whatever it started had ended when the push returned, and it printed nothing\. Whether it deployed anything is UNKNOWN to this tool/);
});

scene("ship: a remote that refuses the merge's push says why in its own lines", async w => {
  mkdirSync(join(w.remote, "hooks"), { recursive: true });
  writeFileSync(join(w.remote, "hooks", "pre-receive"), `#!/bin/sh\nwhile read old new ref; do [ "$ref" = "refs/heads/main" ] && { echo "main is protected: merge the pull request"; exit 1; }; done\nexit 0\n`, { mode: 0o755 });
  const result = await ship({ ...base(w), merge: true, confirm: yes });
  assert.equal(result.isError, true);
  assert.match(result.text, /NOT MERGED: origin refused the push to main: .*origin said: main is protected: merge the pull request/);
  assert.equal(w.remoteHead("main"), w.verified.base);
});

test("ship: the remote's lines are taken from the push's output without the prefix, the control sequences or the progress counters, and are bounded with the end kept", () => {
  const stderr = ["remote: Enumerating objects: 5, done.", "remote: Counting objects:  50% (1/2)\rremote: Counting objects: 100% (2/2), done.", "remote: \x1b[Kdeploying api", "To github.com:acme/app.git", "remote: ", "remote: SHIPPED abc\x1b[K", "error: something local"].join("\n");
  assert.deepEqual(remoteLines(stderr), ["deploying api", "SHIPPED abc"]);
  const many = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
  const { shown, omitted } = boundedSaid(many);
  assert.equal(omitted, 40 - SAID_FIRST - SAID_LAST);
  assert.equal(shown.length, SAID_FIRST + SAID_LAST + 1);
  assert.deepEqual([shown[0], shown.at(-1)], ["line 1", "line 40"]);
  assert.match(shown[SAID_FIRST], /24 lines left out/);
  assert.equal(boundedSaid(["x".repeat(1000)]).shown[0].length, 241);
});

/** A gh that answers the deployments of a commit from a list of readings, the last repeating. */
function deployGh(readings: Array<Array<{ environment: string; state?: string }>> | "fails", asked: string[][] = []): Gh {
  let reading = -1;
  return args => {
    asked.push(args);
    if (args[0] !== "api") return { status: 1, stdout: "", stderr: "no" };
    if (readings === "fails") return { status: 1, stdout: "", stderr: "HTTP 404" };
    if (/\/deployments\?sha=/.test(args[1])) {
      reading = Math.min(reading + 1, readings.length - 1);
      return { status: 0, stdout: JSON.stringify(readings[reading].map((row, id) => ({ id, environment: row.environment }))), stderr: "" };
    }
    const row = readings[reading][Number(/deployments\/(\d+)\/statuses/.exec(args[1])?.[1])];
    return { status: 0, stdout: JSON.stringify(row?.state ? [{ state: row.state, environment_url: `https://${row.environment}.example` }] : []), stderr: "" };
  };
}

test("ship: GitHub's deployments for the merged commit are read with the person's gh, each with its latest state; no answer is undefined, not an empty list", () => {
  const asked: string[][] = [];
  const sha = "a".repeat(40);
  assert.deepEqual(readDeployments(deployGh([[{ environment: "production", state: "success" }, { environment: "staging" }]], asked), "/nowhere", sha), [
    { environment: "production", state: "success", url: "https://production.example" },
    { environment: "staging", state: "pending" },
  ]);
  assert.equal(asked[0][1], `repos/{owner}/{repo}/deployments?sha=${sha}&per_page=10`);
  assert.equal(readDeployments(deployGh("fails"), "/nowhere", sha), undefined);
  assert.deepEqual(readDeployments(deployGh([[]]), "/nowhere", sha), []);
});

scene("ship: on a GitHub remote the result waits a bounded time for the deployment and says its outcome, that it is in flight and how to read it again, that it failed, or that it is unknown", async w => {
  // The remote keeps working (pushes go to the bare repository) while its fetch address is GitHub's, as a real one would be.
  sh(w.user, "config", `url.${w.remote}.insteadOf`, "https://github.com/acme/app.git");
  sh(w.user, "remote", "set-url", "origin", "https://github.com/acme/app.git");
  let waited = 0;
  const pause = async (ms: number) => { waited += ms; };
  // 1. It appears, runs, and ends inside the bound.
  const first = await ship({ ...base(w), merge: true, confirm: yes, pause, gh: deployGh([[], [{ environment: "production", state: "in_progress" }], [{ environment: "production", state: "success" }]]) });
  assert.equal(first.merged, "merged");
  assert.match(first.text, /What the merge set off: a push to main DEPLOYS \(GitHub lists 1 deployment for [0-9a-f]{8}, read with your gh\)\. production: success \(https:\/\/production\.example\)\.\nEvery deployment of it ended in success: it is what runs there now\./);
  assert.equal(waited, 2 * DEPLOY_EVERY_MS);
  // 2. Asked again while one is in flight: one reading, no waiting, and the tool that reads it is named.
  waited = 0;
  const flying = await ship({ ...base(w), merge: true, confirm: yes, pause, gh: deployGh([[{ environment: "production", state: "in_progress" }]]) });
  assert.match(flying.text, /Already in main on origin: .*\nWhat the merge set off: a push to main DEPLOYS .*production: in_progress.*\nSTILL IN FLIGHT: production\. It is not running there yet\. Call railway_ship again with the same arguments to read it again: nothing more is pushed or merged\./);
  assert.equal(waited, 0);
  // 3. Failed, none listed, and no answer: each said as what it is.
  assert.match((await ship({ ...base(w), merge: true, confirm: yes, pause, gh: deployGh([[{ environment: "production", state: "failure" }]]) })).text, /THE DEPLOYMENT FAILED for production: main has the merge and that environment is not running it\./);
  const none = (await ship({ ...base(w), merge: true, confirm: yes, pause, gh: deployGh([[]]) })).text;
  assert.match(none, /What the merge set off: UNKNOWN\. GitHub lists no deployment for [0-9a-f]{8} \(main\): .*That is not "nothing was deployed": say to the person that it is unknown/);
  assert.match((await ship({ ...base(w), merge: true, confirm: yes, pause, gh: deployGh("fails") })).text, /What the merge set off: UNKNOWN\. GitHub did not answer gh's question/);
  assert.match((await ship({ ...base(w), merge: true, confirm: yes, pause })).text, /What the merge set off: UNKNOWN\. gh is not available on this machine/);
});

test("ship: a deployment still in flight at the bound is said to be in flight with the seconds waited; none appearing is unknown after the shorter bound", () => {
  const common = { remote: "origin", into: "main", tip: "b".repeat(40), via: "push" as const, said: [] };
  const flying = describeAfterMerge({ ...common, deployments: [{ environment: "production", state: "queued" }], waitedMs: DEPLOY_WAIT_MS });
  assert.match(flying, /STILL IN FLIGHT after 60 s of waiting: production\. It is not running there yet\. Call railway_ship again/);
  const none = describeAfterMerge({ ...common, deployments: [], waitedMs: DEPLOY_APPEAR_MS });
  assert.match(none, /UNKNOWN\. GitHub lists no deployment for bbbbbbbb \(main\), 15 s after the merge/);
  const other = describeAfterMerge({ ...common, said: ["hello from the host"], why: "origin is neither GitHub nor a repository on this machine, so this tool has nothing to ask but the push's own output" });
  assert.match(other, /origin said during the push to main \(its own lines\):\n  hello from the host\nWhat the merge set off: UNKNOWN\. origin is neither GitHub.*say to the person that it is unknown beyond the lines above/);
  for (const text of [flying, none, other]) assert.doesNotMatch(text, /nothing was deployed(?!")/i);
});

// ---- 7. a credential in what the remote said; a merge's push that goes silent ------------------------------------------

import { PUSH_SILENCE_MS } from "../../mcp/ship.ts";

scene("ship: an address with a password in what the remote printed is masked in the words and in the structured result alike", async w => {
  deployHook(w, `  echo "deploying from https://deploy:hunter2secret@git.example/acme/app.git"\n  echo "SHIPPED"`);
  const result = await ship({ ...base(w), merge: true, confirm: yes });
  assert.equal(result.merged, "merged");
  assert.match(result.text, /deploying from https:\/\/deploy:•••••@git\.example\/acme\/app\.git/);
  const everything = `${result.text}\n${JSON.stringify(result.structured)}`;
  assert.doesNotMatch(everything, /hunter2secret/);
  assert.deepEqual((result.structured.after as AfterMerge).said, ["deploying from https://deploy:•••••@git.example/acme/app.git", "SHIPPED"]);
  assert.deepEqual(remoteLines("remote: postgres://u:p4ssw0rd@db/x\n"), ["postgres://u:•••••@db/x"]);
});

scene("ship: a merge's push that goes silent returns as STILL RUNNING without being stopped; asked again it is read, not pushed twice, and its end is said when it has ended", async w => {
  const log = join(w.root, "hook-log");
  deployHook(w, `  echo "deploy started"\n  echo run >> "${log}"\n  sleep 4\n  echo "SHIPPED $new"`);
  const first = await ship({ ...base(w), merge: true, confirm: yes, pushSilenceMs: 600 });
  assert.equal(first.isError, undefined);
  assert.equal(first.merged, undefined, "not said to be merged: it was not read");
  assert.match(first.text, /THE MERGE'S PUSH IS STILL RUNNING: no line from origin for 1 s, so this call returned without it\. The push was not stopped and goes on/);
  assert.match(first.text, /origin said so far \(its own lines\):\n  deploy started\n/);
  assert.match(first.text, /Do not tell the person it is merged, deployed, or not deployed: it is in flight\. Call railway_ship again with the same arguments/);
  assert.doesNotMatch(first.text, /SHIPPED/);
  // Asked again while it runs: the work is on main (post-receive runs after the ref moves), and the push is said to be running still.
  const during = await ship({ ...base(w), merge: true, confirm: yes, pushSilenceMs: 600 });
  assert.match(during.text, /Already in main on origin: .*\norigin said during the push to main \(its own lines\):\n  deploy started\nWhat the merge set off: .*THE PUSH THAT CARRIED THIS MERGE IS STILL RUNNING: what it started on origin has not ended/);
  // The push was not killed: it ends, and the next reading has its last line.
  await new Promise(done => setTimeout(done, 4600));
  const after = await ship({ ...base(w), merge: true, confirm: yes, pushSilenceMs: 600 });
  assert.match(after.text, /origin said during the push to main \(its own lines\):\n  deploy started\n  SHIPPED [0-9a-f]{40}\nWhat the merge set off: .*was still running when the earlier call returned and HAS ENDED since/);
  assert.equal(readFileSync(log, "utf8"), "run\n", "the hook ran once: nothing was pushed twice");
  assert.equal(PUSH_SILENCE_MS, 120_000);
});

scene("ship: a merge's push that keeps printing is waited for past the silence bound, and one silent before the branch moves is not pushed beside", async w => {
  deployHook(w, `  for n in 1 2 3 4 5; do echo "step $n"; sleep 0.3; done\n  echo "SHIPPED"`);
  const result = await ship({ ...base(w), merge: true, confirm: yes, pushSilenceMs: 900 });
  assert.equal(result.merged, "merged");
  assert.match(result.text, /  step 5\n  SHIPPED\nWhat the merge set off: .*had ended when the push returned/);
});

scene("ship: a push held silent by the remote before the branch moves is said to be running, and a second call pushes nothing beside it", async w => {
  mkdirSync(join(w.remote, "hooks"), { recursive: true });
  writeFileSync(join(w.remote, "hooks", "pre-receive"), `#!/bin/sh\necho "checking"\nsleep 4\nexit 0\n`, { mode: 0o755 });
  // The branch push passes through the same hook (4 s); the merge's push is the one that is watched.
  const first = await ship({ ...base(w), merge: true, confirm: yes, pushSilenceMs: 500 });
  assert.match(first.text, /THE MERGE'S PUSH IS STILL RUNNING/);
  const second = await ship({ ...base(w), merge: true, confirm: async () => assert.fail("asked to merge beside a running push"), pushSilenceMs: 500 });
  assert.match(second.text, /NOT MERGED YET: the push of this merge to main on origin, started by an earlier call, is STILL RUNNING and main does not hold the work yet\. Nothing was pushed again\. origin has said so far: checking/);
  await new Promise(done => setTimeout(done, 4500));
  const third = await ship({ ...base(w), merge: true, confirm: yes, pushSilenceMs: 500 });
  assert.match(third.text, /Already in main on origin: merged tree equals the verified tree/);
  assert.equal(w.remoteHead("main"), w.verified.commit);
});

// ---- 8. the way to look, and what to tell the person (door B, S4 run 2) --------------------------------------------------

import { addressesIn, askYourself, claimsSuccess, closingLines, describeAddresses, productionSaid } from "../../mcp/ship.ts";

scene("ship: a merge's result ends with the three things to tell the person, in order (merged at which commit; the branch holds what was verified; production and how that is known), then production's addresses with the services the merge changed first", async w => {
  deployHook(w, `  echo "deploying api"\n  echo "api: https://api-production.example.app/health 200"\n  echo "SHIPPED $new: api in 83.9s; health 200"`);
  const addresses = [
    { service: "web", url: "https://web-production.example.app", from: "the Railway file", root: "apps/web" },
    { service: "site", url: "https://launchpad.example.com", from: "the environment's record on this machine", root: "." },
  ];
  const result = await ship({ ...base(w), merge: true, confirm: yes, addresses });
  const tip = w.remoteHead("main");
  const closing = result.text.slice(result.text.indexOf("Tell the person"));
  assert.deepEqual(closing.split("\n").slice(0, 4), [
    "Tell the person these three things, in this order:",
    `  1. Merged: main on origin is at ${tip.slice(0, 8)}.`,
    `  2. main holds exactly what was verified: its tree is the tree railway_check passed on (${w.verified.tree.slice(0, 8)}).`,
    `  3. Production: YES, by the deploy's own output (origin's own output during the push), whose last line was "SHIPPED ${tip}: api in 83.9s; health 200". Say that first; then ask it yourself and say what you saw: curl -i https://launchpad.example.com ; curl -i https://api-production.example.app/health (production answers: only read).`,
  ]);
  // The world's change is in a.txt at the root: the service whose directory is the root is marked changed and comes first; the address the remote printed is there with where it came from.
  assert.match(closing, /\nTo look at production yourself, request the services this merge changed \(an HTTP request from here; what answers is production, so only read\): site https:\/\/launchpad\.example\.com \(from the environment's record on this machine\)\.\nOther public addresses of production: api https:\/\/api-production\.example\.app\/health \(from origin's own lines\); web https:\/\/web-production\.example\.app \(from the Railway file\)\.$/);
  assert.ok(result.text.endsWith(closing), "nothing follows the closing lines");
  // Asked again: the same three, said as already merged.
  const again = await ship({ ...base(w), merge: true, confirm: yes, addresses });
  assert.match(again.text, /  1\. It is merged: main on origin is at [0-9a-f]{8}\.\n  2\. main holds exactly what was verified/);
});

scene("ship: with no address knowable the result says so in one line, and production is UNKNOWN rather than not deployed", async w => {
  const result = await ship({ ...base(w), merge: true, confirm: yes });
  assert.match(result.text, /  3\. Production: UNKNOWN to this tool \(see above for why\)\. Do not say nothing was deployed: say it is unknown, or look yourself and say what you saw\.\nNo public address of production is known to this tool \(none in the remote's lines, the Railway file, or an environment record on this machine\): to look at production yourself, ask the person for its address\.$/);
});

scene("ship: a deploy that reported success and no address known (door B, S4 run 3): the third line says YES by the deploy's own output first and the limit after, never to lead with what cannot be confirmed", async w => {
  // The stand-in of that run: it names the merge, the services and a verdict, and prints no address; the Railway file declares no domain and no environment record is on the machine.
  deployHook(w, `  echo "Merge $old..$new -> launchpad-app / production (raildev)"\n  echo "  api: deploying"\n  echo "SHIPPED $new: api in 81.4s, web in 38.4s; health 200; no failures"`);
  const result = await ship({ ...base(w), merge: true, confirm: yes, addresses: [] });
  const third = result.text.split("\n").find(line => line.startsWith("  3. Production:"))!;
  assert.match(third, /^  3\. Production: YES, by the deploy's own output \(origin's own output during the push\), whose last line was "SHIPPED [0-9a-f]{40}: api in 81\.4s, web in 38\.4s; health 200; no failures"\. Asked "is production running it\?", answer YES by that output FIRST and quote the line; only then the limit: this tool did not request production itself, because no address of it is known here\. Do not lead with what you cannot confirm\.$/);
  assert.ok(third.indexOf("YES") < third.indexOf("limit"), "the answer comes before the limit");
  assert.match(result.text, /\nNo public address of production is known to this tool /);
});

test("ship: what a deploy printed last counts as success only by its own plain claim; how to ask production oneself names the changed services first, with the health path the Railway file declares", () => {
  for (const line of ["SHIPPED 580ed71: api in 81.4s, web in 38.4s; health 200", "Deployment successful", "deploy complete", "api deployed"]) assert.equal(claimsSuccess(line), true, line);
  for (const line of ["NOT SHIPPED 580ed71: api failed", "SHIPPED WITH PROBLEMS: web health 502", "deploying api", "remote: Resolving deltas: 100% (3/3), done.", "deploy failed", "health 200 then rolled back"]) assert.equal(claimsSuccess(line), false, line);
  assert.equal(askYourself([]), "");
  assert.equal(
    askYourself([
      { service: "web", url: "https://web.example.app", from: "the Railway file", health: "/" },
      { service: "api", url: "https://api.example.app", from: "the Railway file", health: "/health", changed: true },
      { service: "api", url: "https://api.example.app", from: "the environment's record on this machine" },
      { service: "docs", url: "https://docs.example.app", from: "the Railway file" },
    ]),
    "ask it yourself and say what you saw: curl -i https://api.example.app/health ; curl -i https://web.example.app/ (production answers: only read)",
  );
  // A path the remote printed is kept as printed.
  assert.match(askYourself([{ service: "api", url: "https://api.example.app/ready", from: "origin's own lines", health: "/health" }]), /curl -i https:\/\/api\.example\.app\/ready /);
  const after = { remote: "origin", into: "main", tip: "b".repeat(40), via: "push" as const, said: ["deploying api", "api: still starting"], hooks: ["post-receive"], waitedMs: 0 };
  // A last line that claims nothing is the remote's account, not a yes.
  assert.equal(productionSaid(after), `by origin's own output during the push, whose last line was "api: still starting". That is the remote's account, not something this tool looked at: say it as that`);
  assert.match(productionSaid(after, [{ service: "api", url: "https://api.example.app", from: "the Railway file", health: "/health" }]), /say it as that, or ask it yourself and say what you saw: curl -i https:\/\/api\.example\.app\/health /);
  // Already merged: the output is that of the push that carried the merge.
  assert.match(productionSaid({ ...after, via: "already", said: ["SHIPPED abc: health 200"] }), /^YES, by the deploy's own output \(origin's own output of the push that carried the merge\)/);
  // GitHub's record of success, with an address: how to ask follows it.
  assert.equal(productionSaid({ ...after, hooks: undefined, said: [], via: "site", deployments: [{ environment: "production", state: "success" } as never] }, [{ service: "web", url: "https://web.example.app", from: "the Railway file" }]), "RUNNING IT (production), as GitHub's deployment record says; ask it yourself and say what you saw: curl -i https://web.example.app (production answers: only read)");
});

test("ship: production in the closing lines is running it, in flight, failed or unknown by GitHub's record; a squash says the same files; addresses in the remote's lines leave out the repository's own", () => {
  const verified = { commit: "c".repeat(40), tree: "d".repeat(40), base: "e".repeat(40) };
  const common = { remote: "origin", into: "main", tip: "b".repeat(40), via: "site" as const, said: [], waitedMs: 0 };
  const line = (deployments: Array<{ environment: string; state: string }>) => closingLines({ after: { ...common, deployments }, merged: "squashed", verified, addresses: [] }).split("\n")[3];
  assert.equal(line([{ environment: "production", state: "success" }]), "  3. Production: RUNNING IT (production), as GitHub's deployment record says.");
  assert.match(line([{ environment: "production", state: "in_progress" }]), /^  3\. Production: IN FLIGHT, not running it yet \(production\), as GitHub's deployment record says; call railway_ship again/);
  assert.match(line([{ environment: "production", state: "failure" }]), /^  3\. Production: NOT RUNNING IT: the deployment FAILED \(production\)/);
  assert.match(closingLines({ after: { ...common, deployments: [] }, merged: "squashed", verified, addresses: [] }), /  2\. main holds exactly what was verified: the same files as the verified commit cccccccc \(squashed into another commit\)\.\n  3\. Production: UNKNOWN/);
  assert.deepEqual(
    addressesIn(["To github.com:acme/app.git", "Create a pull request: https://github.com/acme/app/pull/new/x", "web https://web.example.app.", "see https://web.example.app and (api: https://api.example.app/health)"], "origin").map(each => [each.service, each.url]),
    [["web", "https://web.example.app"], ["api", "https://api.example.app/health"]],
  );
  assert.match(describeAddresses([{ service: "web", url: "https://web.example.app", from: "the Railway file" }]), /^To look at production yourself, request its public addresses .*: web https:\/\/web\.example\.app \(from the Railway file\)\.$/);
});

// ---- 9. the stand-in's own address line (test/harness/merge-trigger.ts, 555c0dd) ---------------------------------------

scene("ship: the stand-in's address line, exactly as it prints it (two leading spaces, the service, the address with its health path, the status), reaches the result: the third line says YES by the deploy's output and gives the curl", async w => {
  // Its lines, in its order: the merge, the per-service lines, the addresses asked after the verify, the verdict.
  deployHook(w, `  echo "Merge $old..$new -> launchpad-app / production (raildev)"\n  echo "  api: deploying"\n  echo "  api https://api-production-1f2e.up.railway-dev.app/health 200"\n  echo "  web https://web-production-9a0b.up.railway-dev.app/ 200"\n  echo "SHIPPED $new: api in 81.4s, web in 38.4s; health 200; no failures"`);
  const result = await ship({ ...base(w), merge: true, confirm: yes, addresses: [] });
  const third = result.text.split("\n").find(line => line.startsWith("  3. Production:"))!;
  assert.match(third, /^  3\. Production: YES, by the deploy's own output \(origin's own output during the push\), whose last line was "SHIPPED [0-9a-f]{40}: [^"]*"\. Say that first; then ask it yourself and say what you saw: curl -i https:\/\/api-production-1f2e\.up\.railway-dev\.app\/health ; curl -i https:\/\/web-production-9a0b\.up\.railway-dev\.app\/ \(production answers: only read\)\.$/);
  assert.match(result.text, /\nTo look at production yourself, request its public addresses [^\n]*: api https:\/\/api-production-1f2e\.up\.railway-dev\.app\/health \(from origin's own lines\); web https:\/\/web-production-9a0b\.up\.railway-dev\.app\/ \(from origin's own lines\)\.$/);
  assert.doesNotMatch(result.text, /No public address of production is known/);
});

test("ship: the stand-in's line read alone: the service is the line's first word and the trailing status is not part of the address, with git's own prefix or without", () => {
  for (const line of ["  api https://api-production-1f2e.up.railway-dev.app/health 200", "remote:   api https://api-production-1f2e.up.railway-dev.app/health 200", "  api https://api-production-1f2e.up.railway-dev.app/health 503"]) {
    assert.deepEqual(addressesIn(remoteLines(line.startsWith("remote:") ? line : `remote: ${line}`).length ? remoteLines(line.startsWith("remote:") ? line : `remote: ${line}`) : [line], "origin"), [{ service: "api", url: "https://api-production-1f2e.up.railway-dev.app/health", from: "origin's own lines" }], line);
    assert.deepEqual(addressesIn([line.replace(/^remote: /, "")], "origin").map(each => [each.service, each.url]), [["api", "https://api-production-1f2e.up.railway-dev.app/health"]], line);
  }
});

// ship-confirmation-one-rule (docs/decisions.md): the person's approval of the railway_ship call in their agent host is
// the confirmation, through either door. A ship relayed from inside a sandbox merges exactly as one asked outside does.
const closingOf = (text: string): string => text.slice(text.indexOf("Tell the person")).replace(/[0-9a-f]{7,40}/g, "H");
let outsideClosing = "";
scene("one rule, outside: a ship asked on the person's machine, with a verified record, merges and closes with the three lines", async w => {
  const { shipConfirmation } = await import("../../mcp/server.ts");
  const outside = shipConfirmation(undefined);
  assert.deepEqual([outside.said, outside.from], ["", undefined]);
  const result = await ship({ ...base(w), merge: true, confirm: outside.confirm });
  assert.equal(result.merged, "merged");
  outsideClosing = closingOf(result.text);
  assert.match(outsideClosing, /^Tell the person these three things, in this order:\n  1\. .*\n  2\. .*\n  3\. /);
});
scene("one rule, inside: the same ship relayed from inside a sandbox merges on the same approval, with the same three closing lines, and says who did what; without a record it is refused as before", async w => {
  const server = await import("../../mcp/server.ts");
  const inside = server.shipConfirmation("40c6e2e8-8652-4b6a-9f98-268a226afd67");
  const result = await ship({ ...base(w), merge: true, confirm: inside.confirm });
  assert.equal(result.isError, undefined);
  assert.equal(result.merged, "merged");
  assert.equal(result.structured.confirmed, true);
  assert.equal(w.remoteHead("main"), w.verified.commit);
  assert.doesNotMatch(result.text, /NOT MERGED|could not be asked/);
  assert.ok(outsideClosing);
  assert.equal(closingOf(result.text), outsideClosing, "the same three closing lines as from outside");
  // Honest about who did what: asked from inside, every git step by the client on the person's machine.
  assert.equal(inside.from, "40c6e2e8-8652-4b6a-9f98-268a226afd67");
  assert.equal(inside.said, "Asked from inside sandbox 40c6e2e8: the verified commit came out of that sandbox by export, and every git step below (the push, and the merge when one was made) was done on the person's machine by the client attached there, with the person's own git. The person's approval of this railway_ship call in their agent host is the confirmation; nothing asked a second time.");
  // Every other refusal stands, whoever asks: no record, the code moved, uncommitted work.
  assert.equal(server.notShippable(undefined, { head: w.verified.commit, uncommitted: [] }, "sandbox 40c6e2e8"), "No passing railway_check is on record for sandbox 40c6e2e8, so there is no verified commit to ship. Run railway_check; when it passes, ship.");
  const record = { sandbox: "40c6e2e8-8652-4b6a-9f98-268a226afd67", branch: "feature", commit: w.verified.commit, tree: w.verified.tree, base: w.verified.base, generation: 2, at: "2026-12-06T12:52:19.129Z", uncommitted: [] as string[] };
  assert.equal(server.notShippable(record, { head: w.verified.commit, uncommitted: [] }, "sandbox 40c6e2e8"), "");
  assert.notEqual(server.notShippable(record, { head: "1".repeat(40), uncommitted: [] }, "sandbox 40c6e2e8"), "");
  assert.notEqual(server.notShippable(record, { head: w.verified.commit, uncommitted: ["a.ts"] }, "sandbox 40c6e2e8"), "");
  assert.notEqual(server.notShippable({ ...record, uncommitted: ["a.ts"] }, { head: w.verified.commit, uncommitted: [] }, "sandbox 40c6e2e8"), "");
  // toolShip uses that one confirmation for every caller: the stop for a relayed call is gone.
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(source, /const confirmation = shipConfirmation\(calls\.getStore\(\)\?\.caller\);/);
  assert.match(source, /\n    confirm: confirmation\.confirm,\n/);
  assert.doesNotMatch(source, /relayed \? \{\} : \{ confirm/);
});

// From inside a sandbox the agent cannot request production (the network guard): the relay on the person's machine
// makes the read-only request at ship's end, the closing line says to quote it, and look=true asks again later.
import { lookAt, lookedSaid, mayLook } from "../../mcp/ship.ts";

scene("ship from inside: after the merge the person's machine asks production itself (GET, the health path, only addresses the remote's lines or the Railway file named), and the third closing line holds what it saw", async w => {
  deployHook(w, `  echo "deploying api"\n  echo "  api https://api-production.example.app/health 200"\n  echo "SHIPPED $new: api in 83.9s; health 200"`);
  const addresses = [
    { service: "web", url: "https://web-production.example.app", from: "the Railway file", root: "apps/web", health: "/healthz" },
    { service: "site", url: "https://launchpad.example.com", from: "the environment's record on this machine", root: "." },
  ];
  const asked: Array<{ url: string; method?: string }> = [];
  const fake = (async (url: string, init?: { method?: string }) => (asked.push({ url, ...(init?.method ? { method: init.method } : {}) }), { status: url.includes("web-") ? 503 : 200, body: null })) as unknown as typeof fetch;
  const result = await ship({ ...base(w), merge: true, confirm: yes, addresses, look: given => lookAt(given, { fetch: fake, now: () => new Date("2026-12-06T14:20:11.000Z") }) });
  assert.equal(result.merged, "merged");
  const tip = w.remoteHead("main");
  // GET only; the address from the environment's record is not asked; the Railway file's is asked at its health path.
  assert.deepEqual(asked.sort((a, b) => a.url.localeCompare(b.url)), [{ url: "https://api-production.example.app/health", method: "GET" }, { url: "https://web-production.example.app/healthz", method: "GET" }]);
  const closing = result.text.slice(result.text.indexOf("Tell the person")).split("\n");
  assert.equal(closing[3], `  3. Production: YES, by the deploy's own output (origin's own output during the push), whose last line was "SHIPPED ${tip}: api in 83.9s; health 200". Say that first; then quote what was seen when production was asked from the person's machine at 2026-12-06 14:20:11 UTC (GET, read only): api https://api-production.example.app/health 200, web https://web-production.example.app/healthz 503. NOT every address answered with success: say which did not. You are inside the sandbox and cannot request production yourself (its network guard): do not try, and do not say you could not look, because this is the look.`);
  assert.equal(closing[4], "To ask production again later (a deploy still in flight, or the person asks again): railway_ship look=true. It makes the same read-only GET from the person's machine and ships nothing.");
  assert.equal(closing.length, 5);
  assert.doesNotMatch(closing.join("\n"), /curl -i|request .* yourself, request/);
  assert.deepEqual((result.structured.looked as { rows: unknown[] }).rows.length, 2);
  // Asked from outside (no look handed in), the advice is still the agent's own curl: see the scene above this section.
});

test("the look at production: only allowed addresses, GET only, bounded, an address that does not answer is said; look=true asks the kept and the declared addresses and ships nothing", async () => {
  assert.deepEqual([mayLook({ service: "a", url: "https://a", from: "origin's own lines" }), mayLook({ service: "a", url: "https://a", from: "the Railway file" }), mayLook({ service: "a", url: "https://a", from: "the environment's record on this machine" })], [true, true, false]);
  const methods: string[] = [];
  const slow = (async (url: string, init?: { method?: string; signal?: AbortSignal }) => {
    methods.push(init?.method ?? "");
    // What a fetch does when its signal's time runs out (the signal's own timer does not hold the test's loop open, so the stand-in keeps one).
    if (url.includes("slow")) return new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("timed out"), { name: "TimeoutError" })), 30));
    assert.ok(init?.signal, "every request is bounded");
    return { status: 200, body: null };
  }) as unknown as typeof fetch;
  const looked = await lookAt(
    [
      { service: "api", url: "https://api.example.app/health", from: "origin's own lines" },
      { service: "api", url: "https://api.example.app/health", from: "the Railway file" },
      { service: "slow", url: "https://slow.example.app", from: "the Railway file", changed: true },
      { service: "x", url: "https://not-asked.example.app", from: "the environment's record on this machine" },
    ],
    { fetch: slow, timeoutMs: 1000, now: () => new Date("2026-12-06T14:20:11.000Z") },
  );
  assert.deepEqual(methods, ["GET", "GET"]);
  assert.deepEqual(looked.rows, [{ service: "slow", url: "https://slow.example.app", error: "no answer in 1 s" }, { service: "api", url: "https://api.example.app/health", status: 200 }]);
  assert.equal(lookedSaid(looked), "asked from the person's machine at 2026-12-06 14:20:11 UTC (GET, read only): slow https://slow.example.app DID NOT ANSWER (no answer in 1 s), api https://api.example.app/health 200");
  assert.equal((await lookAt(Array.from({ length: 9 }, (_, index) => ({ service: `s${index}`, url: `https://s${index}.example.app`, from: "the Railway file" })), { fetch: slow })).rows.length, 4, "a short bound on how many");
  // railway_ship look=true.
  const { lookAgain } = await import("../../mcp/server.ts");
  const seen: string[] = [];
  const again = await lookAgain(
    [{ service: "api", url: "https://api.example.app/health", from: "origin's own lines" }],
    [{ service: "web", url: "https://web.example.app", from: "the Railway file" }, { service: "site", url: "https://site.example.com", from: "the environment's record on this machine" }],
    async given => (seen.push(...given.map(each => each.url)), { at: "2026-12-06T15:00:00.000Z", rows: given.map(each => ({ service: each.service, url: each.url, status: 200 })) }),
  );
  assert.deepEqual(seen, ["https://api.example.app/health", "https://web.example.app"]);
  assert.equal(again.content[0]!.text, "Production, asked from the person's machine at 2026-12-06 15:00:00 UTC (GET, read only): api https://api.example.app/health 200, web https://web.example.app 200. Nothing was shipped or changed: this was a look. Quote it as what the person's machine saw at that time; the addresses are the ones the remote's own lines named at the last ship and the Railway file's.");
  assert.equal(again.isError, undefined);
  const none = await lookAgain([], [{ service: "site", url: "https://site.example.com", from: "the environment's record on this machine" }], async () => assert.fail("asked"));
  assert.match(none.content[0]!.text, /^Nothing was asked and nothing was shipped: no public address of production is known to this tool/);
  // In the tool: a relayed ship hands the look in, an outside one does not; look=true returns before anything is read of a sandbox.
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(source, /\.\.\.\(confirmation\.from \? \{ look: \(addresses: Address\[\]\) => lookAt\(addresses\) \} : \{\}\),/);
  const body = source.slice(source.indexOf("async function toolShip"));
  assert.ok(body.indexOf("if (input.look === true) {") > 0 && body.indexOf("if (input.look === true) {") < body.indexOf("const reached ="));
});

// file-copy-never-merges (docs/decisions.md; review round 20 e1): the sandbox cannot be asked at ship time, a file on
// this machine still holds an earlier pass (the check inside has failed since, which the file cannot know): the branch
// is pushed, the pull request is named, and nothing merges, merge=true included.
scene("a ship that rests on this machine's copy of the record pushes and does not merge, merge=true included, and says why", async w => {
  const server = await import("../../mcp/server.ts");
  const { changesOf, verifiedForShip } = await import("../../mcp/changes.ts");
  const SANDBOX = "40c6e2e8-8652-4b6a-9f98-268a226afd67";
  // The inside check failed: while the sandbox answers, there is no record and nothing ships.
  const answering = await changesOf({ request: async () => ({ where: { generation: 3, applied: 3 }, branch: "feature", head: w.verified.commit, tree: w.verified.tree, base: w.verified.base, commits: [], uncommitted: [], stat: "", lastCheckFailed: { at: "2026-12-06T14:02:03.000Z", generation: 3, head: w.verified.commit, tree: w.verified.tree } }) } as never);
  const stale = { sandbox: SANDBOX, branch: "feature", commit: w.verified.commit, tree: w.verified.tree, base: w.verified.base, generation: 2, at: "2026-12-06T13:00:00.000Z", uncommitted: [] as string[] };
  assert.equal(verifiedForShip(answering, SANDBOX, stale), undefined);
  // At ship time /git does not answer: the stale file is all there is, and it is marked as that.
  const now = await changesOf({ request: async () => { throw new Error("the sandbox did not answer"); } } as never).catch(() => undefined);
  assert.equal(now, undefined);
  const record = verifiedForShip(now, SANDBOX, stale);
  assert.equal(record?.fromFile, true);
  assert.equal(server.notShippable(record, undefined, "sandbox 40c6e2e8"), "", "the copy still lets the branch be pushed");
  const byCopy = server.fileCopyShip(record, { pr: false, merge: true });
  assert.deepEqual(byCopy, { pr: true, merge: false, said: "The sandbox could not be asked, so this rests on this machine's copy of its record: pushed, NOT merged (merge=true was asked and not done). Ask again when the sandbox answers, or merge the pull request yourself." });
  const main = w.remoteHead("main");
  const result = await ship({ ...base(w), pr: byCopy.pr, merge: byCopy.merge, confirm: async () => assert.fail("a ship on the copy asks nothing: it does not merge") });
  assert.equal(result.isError, undefined);
  assert.equal(w.remoteHead("feature"), w.verified.commit, "pushed");
  assert.equal(w.remoteHead("main"), main, "NOT merged");
  assert.equal(result.merged, undefined);
  assert.match(result.text, /^Pushed [0-9a-f]{12} to feature on origin/);
  assert.match(result.text, /pull request/i, "the pull request is named");
  // With the sandbox's own answer what was asked stands; with pr only, the words do not speak of a merge that was not asked.
  assert.deepEqual(server.fileCopyShip({}, { pr: false, merge: true }), { pr: false, merge: true, said: "" });
  assert.deepEqual(server.fileCopyShip(record, { pr: false, merge: false }), { pr: false, merge: false, said: "The sandbox could not be asked, so this rests on this machine's copy of its record: pushed, not merged." });
  // toolShip goes by it.
  const source = readFileSync(new URL("../../mcp/server.ts", import.meta.url), "utf8");
  assert.match(source, /const byCopy = fileCopyShip\(record, \{ pr: input\.pr === true, merge: input\.merge === true \}\);/);
  assert.match(source, /\n    pr: byCopy\.pr,\n    merge: byCopy\.merge,\n/);
  assert.doesNotMatch(source.slice(source.indexOf("async function toolShip")), /merge: input\.merge === true,\n    confirm/);
});
