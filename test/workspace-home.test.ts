import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";

// The six workspace tools can run in a hosted MCP server as they are (docs/design/workspace.md section 16.2, row
// "The six workspace tools"): mcp/workspace.ts reaches the user's files, git and Docker only through the `Channel` it
// is handed, never by itself. That is true because the file, and everything it imports that survives type erasure,
// loads no module that can touch the machine it runs on. This test fails the day that stops being true.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --test test/workspace-home.test.ts

const ROOT = resolve(import.meta.dirname, "..");
const TOOLS = resolve(ROOT, "mcp", "workspace.ts");

/** What the tools may load: hashing, and nothing that reads a disk, starts a process or opens a socket. */
const ALLOWED = new Set(["node:crypto"]);

/** Every module a source loads at run time: static imports and re-exports that are not type-only, dynamic imports, requires. */
export function loads(source: string): string[] {
  const bare = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const found: string[] = [];
  for (const match of bare.matchAll(/^\s*(import|export)\s+(type\s+)?([^"'`;]*?\sfrom\s+)?["']([^"']+)["']/gm)) if (!match[2]) found.push(match[4]!);
  for (const match of bare.matchAll(/\b(?:import|require)\s*\(\s*["'`]([^"'`]+)["'`]/g)) found.push(match[1]!);
  // A dynamic import or require of something that is not a plain string cannot be followed, so it is not allowed at all.
  for (const match of bare.matchAll(/\b(?:import|require)\s*\(\s*(?!["'`])([^)]{0,40})/g)) found.push(`<computed: ${match[1]!.trim()}>`);
  return found;
}

/** The modules outside the allowed set that a file loads, itself or through its relative imports. */
function reaches(file: string, seen = new Set<string>()): string[] {
  if (seen.has(file)) return [];
  seen.add(file);
  const out: string[] = [];
  for (const name of loads(readFileSync(file, "utf8"))) {
    if (name.startsWith(".")) out.push(...reaches(resolve(dirname(file), name), seen).map(found => `${found} (through ${name})`));
    else if (!ALLOWED.has(name)) out.push(name);
  }
  return out;
}

test("the six workspace tools load nothing that reaches this machine's files, git or Docker: everything goes through the channel", () => {
  assert.deepEqual(reaches(TOOLS), [], "mcp/workspace.ts must reach a workspace only through the Channel it is handed; move the local work to the caller, or change docs/design/workspace.md section 16 in the same commit");
});

test("the tools still act through the channel, so the check above is about something", () => {
  const source = readFileSync(TOOLS, "utf8");
  for (const route of ["/read", "/edit", "/search", "/list", "/run"]) assert.ok(source.includes(`channel.request(\n    "${route}"`) || source.includes(`channel.request("${route}"`), `no request on the channel for ${route}`);
});

test("the check sees every way a module is loaded, and ignores what type erasure removes", () => {
  assert.deepEqual(loads('import { readFileSync } from "node:fs";'), ["node:fs"]);
  assert.deepEqual(loads('import "node:child_process";'), ["node:child_process"]);
  assert.deepEqual(loads('export { git } from "../src/seed.ts";'), ["../src/seed.ts"]);
  assert.deepEqual(loads('const fs = await import("node:fs");'), ["node:fs"]);
  assert.deepEqual(loads('const cp = require("child_process");'), ["child_process"]);
  assert.deepEqual(loads("const m = await import(name);"), ["<computed: name>"]);
  assert.deepEqual(loads('import type { Container } from "../src/docker.ts";\n// import { x } from "node:fs";\n/* import "node:os"; */'), []);
  assert.deepEqual(loads('import {\n  createHash,\n} from "node:crypto";'), ["node:crypto"]);
});
