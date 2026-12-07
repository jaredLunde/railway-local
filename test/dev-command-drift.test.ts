// The dev-command rules are a hand port of the platform's (express-agent's magicpack; decision
// dev-command-is-found-not-asked). This test makes the port's drift visible: it reads magicpack's OWN test cases for
// the dev command out of the monorepo at the commit the port was read at (`MAGICPACK_COMMIT`), runs the port over each
// case's files, and compares with what magicpack's test asserts. Nothing of express-agent is run or built: its Rust
// test source is read (`git show <commit>:<file>`), the file lists and the asserted `dev()` taken from it.
//
// Skipped, with the reason said, when the monorepo is not on this machine or does not hold that commit. Where it is
// looked for: RLOCAL_RAILDEV_ROOT (the same checkout `--target raildev` uses), else ~/Code/monorepo.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MAGICPACK_COMMIT, platformDevCommand } from "../src/dev-command.ts";

const SOURCES = ["packages/express-agent/src/magicpack/signals/package/mod.rs", "packages/express-agent/src/magicpack/signals/framework.rs"];

/**
 * Cases where the port is known to answer otherwise than magicpack's test, each with why. A case here still runs:
 * it must differ as said (a case that came to agree, or differs another way, fails), so the list cannot rot.
 */
const KNOWN: Record<string, { ours: string | undefined; why: string }> = {};

export interface RustCase {
  name: string;
  files: Record<string, string>;
  /** What the test asserts of the first service's `dev()`: a command, or null for None. */
  dev: string | null;
}

/** Reads one Rust string literal that starts at `at` (`"…"`, `b"…"`, `r#"…"#`, `br#"…"#`); undefined when there is none there. */
function literal(text: string, at: number): { value: string; end: number } | undefined {
  let index = at;
  if (text[index] === "b") index += 1;
  if (text[index] === "r") {
    let hashes = 0;
    index += 1;
    while (text[index] === "#") (hashes += 1), (index += 1);
    if (text[index] !== '"') return undefined;
    const close = `"${"#".repeat(hashes)}`;
    const end = text.indexOf(close, index + 1);
    return end < 0 ? undefined : { value: text.slice(index + 1, end), end: end + close.length };
  }
  if (text[index] !== '"') return undefined;
  let value = "";
  for (index += 1; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '"') return { value, end: index + 1 };
    if (char !== "\\") {
      value += char;
      continue;
    }
    const next = text[(index += 1)]!;
    if (next === "n") value += "\n";
    else if (next === "t") value += "\t";
    else if (next === "r") value += "\r";
    else if (next === "0") value += "\0";
    else if (next === "\n") while (/\s/.test(text[index + 1] ?? "")) index += 1; // a line continuation
    else value += next;
  }
  return undefined;
}

/**
 * The cases of one Rust test module: every `#[test] fn` that builds exactly one in-memory tree from literals
 * (`MemoryFs::new(&[…])` or the module's `discover(&[…])`) and asserts `dev()` of the first service. `skipped` names
 * the tests that assert a dev command and could not be read that way.
 */
export function rustCases(source: string): { cases: RustCase[]; skipped: string[] } {
  const cases: RustCase[] = [];
  const skipped: string[] = [];
  const starts = [...source.matchAll(/#\[test\]\s+fn\s+(\w+)\s*\(\)\s*\{/g)];
  starts.forEach((match, order) => {
    const name = match[1]!;
    const body = source.slice(match.index! + match[0].length, starts[order + 1]?.index ?? source.length);
    const asserted = [...body.matchAll(/assert_eq!\(\s*(?:svc|disc\.services\[0\])\.dev\(\),\s*(?:Some\(\s*("(?:[^"\\]|\\.)*")\s*\)|(None))\s*,?\s*\)/g)];
    if (!asserted.length) return;
    const trees = [...body.matchAll(/(?:MemoryFs::new|discover)\(\s*&\[/g)];
    if (trees.length !== 1 || asserted.length !== 1) return void skipped.push(`${name}: ${trees.length} trees, ${asserted.length} assertions of dev()`);
    const files: Record<string, string> = {};
    let index = trees[0]!.index! + trees[0]![0].length;
    let depth = 1;
    let tuple: string[] | undefined;
    let readable = true;
    while (index < body.length && depth > 0) {
      const char = body[index]!;
      const read = /["br]/.test(char) && !/\w/.test(body[index - 1] ?? "") ? literal(body, index) : undefined;
      if (read) {
        tuple?.push(read.value);
        index = read.end;
        continue;
      }
      if (char === "/" && body[index + 1] === "/") {
        index = body.indexOf("\n", index);
        if (index < 0) break;
        continue;
      }
      if (char === "(" && depth === 1) tuple = [];
      else if (char === ")" && depth === 2 && tuple) {
        if (tuple.length === 2) files[tuple[0]!.replace(/^\.\//, "")] = tuple[1]!;
        else readable = false;
        tuple = undefined;
      } else if (/\w/.test(char) && depth === 2 && tuple) {
        // Something that is not a literal inside a tuple (a variable, a macro): its content is not known here.
        const word = /^\w+!?/.exec(body.slice(index))![0];
        if (!/^(?:b|r|br)$/.test(word)) readable = false;
        index += word.length;
        continue;
      }
      if ("([{".includes(char)) depth += 1;
      if (")]}".includes(char)) depth -= 1;
      index += 1;
    }
    if (!readable || !Object.keys(files).length) return void skipped.push(`${name}: its tree is not made of literals only`);
    cases.push({ name, files, dev: asserted[0]![2] ? null : literal(asserted[0]![1]!, 0)!.value });
  });
  return { cases, skipped };
}

test("the Rust reader: literals, raw and byte strings, escapes, tuples; a tree that is not literals is said, not guessed", () => {
  const source = `
    #[test]
    fn a_case() {
        let fs = MemoryFs::new(&[
            ("package.json", r#"{"scripts":{"dev":"vite"}}"#), // a comment with ("x", "y")
            ("src/a.py", "line \\"one\\"\\nline two"),
            ("b.bin", b"bytes"),
        ]);
        assert_eq!(svc.dev(), Some("npm run dev"));
    }
    #[test]
    fn none_case() {
        let disc = discover(&[("x.txt", br#"x"#)]);
        assert_eq!(disc.services[0].dev(), None);
    }
    #[test]
    fn not_literals() {
        let fs = MemoryFs::new(&[("pom.xml", POM)]);
        assert_eq!(svc.dev(), Some("mvn x"));
    }
    #[test]
    fn no_dev_assertion() { let fs = MemoryFs::new(&[("a", "b")]); }
  `;
  const read = rustCases(source);
  assert.deepEqual(read.cases, [
    { name: "a_case", files: { "package.json": '{"scripts":{"dev":"vite"}}', "src/a.py": 'line "one"\nline two', "b.bin": "bytes" }, dev: "npm run dev" },
    { name: "none_case", files: { "x.txt": "x" }, dev: null },
  ]);
  assert.deepEqual(read.skipped, ["not_literals: its tree is not made of literals only"]);
});

const root = process.env.RLOCAL_RAILDEV_ROOT || join(homedir(), "Code", "monorepo");
const show = (file: string): string | undefined => {
  try {
    return execFileSync("git", ["-C", root, "show", `${MAGICPACK_COMMIT}:${file}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
};
const absent = !existsSync(join(root, ".git")) ? "the monorepo is not on this machine (set RLOCAL_RAILDEV_ROOT to its checkout): the port was NOT compared with magicpack's own cases" : show(SOURCES[0]!) === undefined ? `the monorepo checkout does not hold commit ${MAGICPACK_COMMIT}: the port was NOT compared with magicpack's own cases` : undefined;

test(`drift: the port gives what magicpack's own test cases assert for the dev command (checked against monorepo commit ${MAGICPACK_COMMIT})`, { skip: absent }, t => {
  const differ: string[] = [];
  let ran = 0;
  const unread: string[] = [];
  for (const file of SOURCES) {
    const source = show(file);
    assert.ok(source, `${file} at ${MAGICPACK_COMMIT}`);
    const { cases, skipped } = rustCases(source);
    unread.push(...skipped.map(text => `${file.split("/").slice(-2).join("/")} ${text}`));
    for (const each of cases) {
      ran += 1;
      const ours = platformDevCommand({ exists: path => path in each.files, read: path => each.files[path] })?.command;
      const known = KNOWN[each.name];
      if (known) {
        if (ours !== known.ours || ours === (each.dev ?? undefined)) differ.push(`${each.name}: listed as known drift (${known.why}) but the port now gives ${ours ?? "nothing"} and magicpack ${each.dev ?? "nothing"}: correct the list`);
      } else if (ours !== (each.dev ?? undefined)) differ.push(`${each.name}: magicpack asserts ${each.dev ?? "no dev command"}, the port gives ${ours ?? "none"} (files: ${Object.keys(each.files).join(", ")})`);
    }
  }
  t.diagnostic(`checked against monorepo commit ${MAGICPACK_COMMIT}: ${ran} of magicpack's own dev-command cases run through the port, ${Object.keys(KNOWN).length} known to differ, ${unread.length} not readable from the Rust source${unread.length ? ` (${unread.join("; ")})` : ""}`);
  assert.ok(ran >= 20, `only ${ran} cases were read out of magicpack's tests: the reader no longer matches how they are written`);
  assert.deepEqual(differ, []);
});
