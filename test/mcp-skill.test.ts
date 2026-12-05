// Unit tests for mcp/skills.ts: the skill files it accepts, what it answers
// for the MCP skills extension, and how it sits on an SDK server.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --test test/mcp-skill.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  buildSkill,
  DIRECTORY_MIME_TYPE,
  digestOf,
  EXTENSION_ID,
  getSkill,
  isModernRequest,
  isSkillName,
  isSkillUri,
  listSkills,
  loadSkills,
  MAX_FILES_PER_SKILL,
  parseSkillFile,
  readSkillDirectory,
  readSkillResource,
  registerSkills,
  SkillError,
  skillPointer,
  skillResources,
} from "../mcp/skills.ts";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const SKILL_MD = "---\nname: demo\ndescription: Does the demo thing. Use when asked for a demo.\n---\n\n# Demo\n\nBody.\n";
const demo = () =>
  buildSkill(
    "demo",
    new Map([
      ["references/b.md", bytes("b")],
      ["SKILL.md", bytes(SKILL_MD)],
      ["references/deep/c.txt", bytes("c")],
      ["scripts/run.sh", bytes("echo hi\n")],
      ["logo.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47])],
    ]),
  );

test("frontmatter: plain, quoted and nested values", () => {
  const parsed = parseSkillFile(`---\nname: demo\ndescription: "Says: hello # not a comment"\nlicense: 'It''s MIT'\n# a comment\nmetadata:\n  version: "2.1.0"\n  owner: platform\n---\n\n# Title\n`);
  assert.deepEqual(parsed.frontmatter, { name: "demo", description: "Says: hello # not a comment", license: "It's MIT", metadata: { version: "2.1.0", owner: "platform" } });
  assert.equal(parsed.body, "# Title\n");
});

test("frontmatter: refuses what a YAML parser could read differently", () => {
  const withLine = (line: string) => `---\nname: demo\n${line}\n---\nbody`;
  // A host compares its own YAML parse with the listed frontmatter; a guess here would make it drop the skill.
  for (const line of ["description: true", "description: 12", "description: null", "description: a: b", "description: text # trailing", "description: [a, b]", "description: > folded", "description: *anchor", "description:", "- item"]) {
    if (line === "description:") continue; // An empty value opens a nested map: covered below.
    assert.throws(() => parseSkillFile(withLine(line)), undefined, line);
  }
  assert.throws(() => parseSkillFile("name: demo\n"), /must open with/);
  assert.throws(() => parseSkillFile("---\nname: demo\n"), /no closing/);
  assert.throws(() => parseSkillFile("---\nname: a\nname: b\n---\n"), /twice/);
  assert.throws(() => parseSkillFile("---\n  name: a\n---\n"), /indented under nothing/);
  assert.throws(() => parseSkillFile('---\nname: "unterminated\n---\n'), /double-quoted/);
});

test("skill names follow the Agent Skills rule", () => {
  for (const good of ["railway", "git-workflow", "a1", "x".repeat(64)]) assert.equal(isSkillName(good), true, good);
  for (const bad of ["", "Railway", "a_b", "-a", "a-", "a--b", "a b", "x".repeat(65)]) assert.equal(isSkillName(bad), false, bad);
});

test("buildSkill: URIs, digests, sizes, SKILL.md first", () => {
  const skill = demo();
  assert.equal(skill.uri, "skill://demo/SKILL.md");
  assert.equal(skill.root, "skill://demo");
  assert.deepEqual(skill.files.map(file => file.path), ["SKILL.md", "logo.png", "references/b.md", "references/deep/c.txt", "scripts/run.sh"]);
  const main = skill.files[0]!;
  assert.equal(main.size, bytes(SKILL_MD).byteLength);
  assert.equal(main.digest, `sha256:${createHash("sha256").update(SKILL_MD).digest("hex")}`);
  assert.match(digestOf(bytes("")), /^sha256:[0-9a-f]{64}$/);
  assert.equal(main.mimeType, "text/markdown");
  assert.equal(skill.files[1]!.mimeType, "image/png");
});

test("buildSkill: refuses a folder that is not a valid skill", () => {
  assert.throws(() => buildSkill("demo", new Map([["README.md", bytes("x")]])), /no SKILL.md/);
  assert.throws(() => buildSkill("other", new Map([["SKILL.md", bytes(SKILL_MD)]])), /must equal the folder name/);
  assert.throws(() => buildSkill("demo", new Map([["SKILL.md", bytes("---\nname: demo\n---\n")]])), /description/);
  assert.throws(() => buildSkill("Demo", new Map([["SKILL.md", bytes(SKILL_MD.replace("name: demo", "name: Demo"))]])), /lowercase/);
  assert.throws(() => buildSkill("demo", new Map([["SKILL.md", bytes(SKILL_MD.replace(/description: .*/, `description: ${"x".repeat(1025)}`))]])), /1 to 1024/);
  const many = new Map<string, Uint8Array>([["SKILL.md", bytes(SKILL_MD)]]);
  for (let index = 0; index < MAX_FILES_PER_SKILL; index++) many.set(`f${index}.md`, bytes("x"));
  assert.throws(() => buildSkill("demo", many), /over the limit of 512/);
});

test("skills/list and skills/get: a complete manifest, identical entries", () => {
  const skills = [demo()];
  const { skills: entries } = listSkills(skills);
  assert.equal(entries.length, 1);
  const entry = entries[0]!;
  assert.deepEqual(entry.frontmatter, { name: "demo", description: "Does the demo thing. Use when asked for a demo." });
  assert.equal(entry.resources.length, 5);
  assert.equal(entry.resources[0]!.uri, entry.uri); // The manifest includes SKILL.md itself.
  assert.deepEqual(Object.keys(entry.resources[0]!).sort(), ["digest", "size", "uri"]);
  assert.deepEqual(getSkill(skills, "skill://demo/SKILL.md").skill, entry);
  for (const bad of ["skill://demo", "skill://demo/references/b.md", "skill://nope/SKILL.md", undefined]) {
    assert.throws(() => getSkill(skills, bad), (error: unknown) => error instanceof SkillError && error.code === -32602, String(bad));
  }
});

test("resources/read: text as text, binary as base64, nothing for unknown files", () => {
  const skills = [demo()];
  assert.deepEqual(readSkillResource(skills, "skill://demo/SKILL.md"), { contents: [{ uri: "skill://demo/SKILL.md", mimeType: "text/markdown", text: SKILL_MD }] });
  assert.deepEqual(readSkillResource(skills, "skill://demo/logo.png")?.contents[0], { uri: "skill://demo/logo.png", mimeType: "image/png", blob: "iVBORw==" });
  assert.equal(readSkillResource(skills, "skill://demo/missing.md"), undefined);
  assert.equal(readSkillResource(skills, "ui://railway-dev/canvas.html"), undefined);
  assert.equal(isSkillUri(skills, "skill://demo/missing.md"), true);
  assert.equal(isSkillUri(skills, "skill://demo"), true);
  assert.equal(isSkillUri(skills, "skill://demolition/SKILL.md"), false);
  assert.equal(isSkillUri(skills, "ui://railway-dev/canvas.html"), false);
  // What a digest covers is what a read returns.
  const read = readSkillResource(skills, "skill://demo/scripts/run.sh")!.contents[0]!;
  assert.equal(digestOf(bytes(read.text!)), skills[0]!.files.find(file => file.path === "scripts/run.sh")!.digest);
});

test("resources/directory/read: direct children only, folders as inode/directory", () => {
  const skills = [demo()];
  const root = readSkillDirectory(skills, "skill://demo").resources;
  assert.deepEqual(root.map(child => [child.name, child.mimeType]), [["demo", "text/markdown"], ["logo.png", "image/png"], ["references", DIRECTORY_MIME_TYPE], ["scripts", DIRECTORY_MIME_TYPE]]);
  assert.equal(root[2]!.uri, "skill://demo/references");
  const references = readSkillDirectory(skills, "skill://demo/references").resources;
  assert.deepEqual(references.map(child => child.uri), ["skill://demo/references/b.md", "skill://demo/references/deep"]);
  assert.deepEqual(readSkillDirectory(skills, "skill://demo/references/deep").resources.map(child => child.name), ["c.txt"]);
  for (const bad of ["skill://demo/SKILL.md", "skill://demo/nope", "skill://demo/refer", "skill://other", 7]) {
    assert.throws(() => readSkillDirectory(skills, bad), (error: unknown) => error instanceof SkillError && error.code === -32602, String(bad));
  }
});

test("the pointer names each skill by URI and carries the description, never the body", () => {
  const skills = [demo()];
  const pointer = skillPointer(skills);
  assert.match(pointer, /skill:\/\/demo\/SKILL\.md: Does the demo thing/);
  assert.match(pointer, /MCP resource/);
  assert.equal(pointer.includes("Body."), false);
  assert.equal(skillPointer([]), "");
  const long = buildSkill("demo", new Map([["SKILL.md", bytes(SKILL_MD.replace(/description: .*/, `description: ${"word ".repeat(200).trim()}`))]]));
  assert.ok(skillPointer([long]).length < 1400);
  assert.deepEqual(skillResources(skills), [{ uri: "skill://demo/SKILL.md", name: "demo", description: "Does the demo thing. Use when asked for a demo.", mimeType: "text/markdown", size: bytes(SKILL_MD).byteLength }]);
});

test("a modern request is one that names its protocol version in _meta", () => {
  assert.equal(isModernRequest({ params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } }), true);
  assert.equal(isModernRequest({ params: { _meta: { progressToken: 1 } } }), false);
  assert.equal(isModernRequest({ params: {} }), false);
  assert.equal(isModernRequest({}), false);
});

test("loadSkills: reads folders, skips dotfiles and links, and the shipped skill is valid", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-skill-test-"));
  try {
    mkdirSync(join(dir, "demo", "references"), { recursive: true });
    writeFileSync(join(dir, "demo", "SKILL.md"), SKILL_MD);
    writeFileSync(join(dir, "demo", "references", "b.md"), "b");
    writeFileSync(join(dir, "demo", ".DS_Store"), "x");
    writeFileSync(join(dir, "outside.md"), "secret");
    symlinkSync(join(dir, "outside.md"), join(dir, "demo", "link.md"));
    mkdirSync(join(dir, "not-a-skill"));
    writeFileSync(join(dir, "not-a-skill", "README.md"), "x");
    const skills = loadSkills(dir);
    assert.deepEqual(skills.map(skill => skill.name), ["demo"]);
    assert.deepEqual(skills[0]!.files.map(file => file.path), ["SKILL.md", "references/b.md"]);
    assert.deepEqual(loadSkills(join(dir, "missing")), []);
    mkdirSync(join(dir, "broken"));
    writeFileSync(join(dir, "broken", "SKILL.md"), "no frontmatter");
    assert.throws(() => loadSkills(dir), /must open with/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const shipped = loadSkills(join(import.meta.dirname, "..", "mcp", "skill"));
  const railway = shipped.find(skill => skill.name === "railway");
  assert.ok(railway, "mcp/skill/railway is a valid skill");
  assert.ok(railway.files.some(file => file.path === "references/slices.md"));
  assert.ok(railway.files[0]!.size < 15_500, "SKILL.md stays short; detail goes in references/");
  assert.match(railway.files[0]!.bytes.toString("utf8"), /## Tool reference \(update when the tool surface changes\)/);
});

// ---- on a real SDK server ---------------------------------------------------

async function connected(options: { extension?: boolean; modern?: boolean; pointer?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mcp-skill-test-"));
  mkdirSync(join(dir, "demo"));
  writeFileSync(join(dir, "demo", "SKILL.md"), SKILL_MD);
  const server = new Server({ name: "t", version: "1" }, { capabilities: { tools: {}, resources: {} }, instructions: "Own instructions." });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ uri: "ui://t/app.html", name: "app" }] }));
  server.setRequestHandler(ReadResourceRequestSchema, async request => {
    if (request.params.uri !== "ui://t/app.html") throw new Error("unknown");
    return { contents: [{ uri: request.params.uri, mimeType: "text/html", text: "<p>app</p>" }] };
  });
  const registered = registerSkills(server, { dir, ...options });
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  const replies = new Map<number, any>();
  client.onmessage = message => {
    if ("id" in message) replies.set(message.id as number, message);
  };
  await server.connect(serverSide);
  await client.start();
  let id = 0;
  const call = async (method: string, params: object = {}): Promise<any> => {
    const mine = ++id;
    await client.send({ jsonrpc: "2.0", id: mine, method, params });
    for (let tries = 0; tries < 200 && !replies.has(mine); tries++) await new Promise(resolve => setTimeout(resolve, 5));
    return replies.get(mine);
  };
  const close = async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { call, close, registered };
}
const MODERN = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } };

test("registerSkills: a handshake client sees the extension, the pointer and both kinds of resource", async () => {
  const { call, close, registered } = await connected();
  try {
    assert.equal(registered.skills.length, 1);
    const init = (await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "0" } })).result;
    assert.deepEqual(init.capabilities.extensions, { [EXTENSION_ID]: { directoryRead: true } });
    assert.ok(init.capabilities.tools && init.capabilities.resources);
    assert.match(init.instructions, /^READ FIRST\. This server carries a skill/);
    assert.match(init.instructions, /\n\nOwn instructions\.$/);
    assert.equal(init.instructions, registered.instructions);

    assert.deepEqual((await call("resources/list")).result.resources.map((resource: any) => resource.uri), ["ui://t/app.html", "skill://demo/SKILL.md"]);
    assert.equal((await call("resources/read", { uri: "skill://demo/SKILL.md" })).result.contents[0].text, SKILL_MD);
    assert.equal((await call("resources/read", { uri: "ui://t/app.html" })).result.contents[0].text, "<p>app</p>"); // The server's own resource still answers.
    assert.equal((await call("resources/read", { uri: "skill://demo/nope.md" })).error.code, -32602);

    const list = (await call("skills/list")).result;
    assert.equal(list.skills[0].uri, "skill://demo/SKILL.md");
    assert.equal(list.resultType, undefined); // A handshake-era result is left as the server wrote it.
    assert.deepEqual((await call("skills/get", { uri: "skill://demo/SKILL.md" })).result.skill, list.skills[0]);
    assert.equal((await call("skills/get", { uri: "skill://x/SKILL.md" })).error.code, -32602);
    assert.equal((await call("resources/directory/read", { uri: "skill://demo" })).result.resources[0].uri, "skill://demo/SKILL.md");
    assert.equal((await call("server/discover", MODERN)).error.code, -32601); // Not offered unless asked for.
  } finally {
    await close();
  }
});

test("registerSkills: with modern on, server/discover answers and results are completed", async () => {
  const { call, close } = await connected({ modern: true });
  try {
    const discover = (await call("server/discover", MODERN)).result;
    assert.deepEqual(discover.supportedVersions, ["2026-07-28"]);
    assert.equal(discover.resultType, "complete");
    assert.deepEqual(discover.capabilities.extensions, { [EXTENSION_ID]: { directoryRead: true } });
    assert.match(discover.instructions, /skill:\/\/demo\/SKILL\.md/);
    assert.deepEqual(discover._meta, { "io.modelcontextprotocol/serverInfo": { name: "t", version: "1" } });
    const refused = (await call("server/discover", { _meta: { "io.modelcontextprotocol/protocolVersion": "2031-01-01" } })).error;
    assert.equal(refused.code, -32022);
    assert.deepEqual(refused.data, { supported: ["2026-07-28"], requested: "2031-01-01" });
    // The server's own handlers gain what a modern result needs; a handshake request does not.
    assert.equal((await call("tools/list", MODERN)).result.resultType, "complete");
    assert.equal((await call("tools/list")).result.resultType, undefined);
    assert.equal((await call("skills/list", MODERN)).result.resultType, "complete");
    assert.equal((await call("resources/read", { ...MODERN, uri: "ui://t/app.html" })).result.resultType, "complete");
  } finally {
    await close();
  }
});

test("registerSkills: extension and pointer can each be left off; no skills changes nothing", async () => {
  const off = await connected({ extension: false, pointer: false });
  try {
    const init = (await off.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "0" } })).result;
    assert.equal(init.capabilities.extensions, undefined);
    assert.equal(init.instructions, "Own instructions.");
    assert.equal((await off.call("skills/list")).error.code, -32601);
    assert.equal((await off.call("resources/directory/read", { uri: "skill://demo" })).error.code, -32601);
  } finally {
    await off.close();
  }
  const empty = mkdtempSync(join(tmpdir(), "mcp-skill-test-"));
  try {
    const server = new Server({ name: "t", version: "1" }, { capabilities: { tools: {} }, instructions: "Own." });
    const registered = registerSkills(server, { dir: empty, modern: true });
    assert.deepEqual(registered, { skills: [], instructions: "Own." });
    assert.equal((server as any)._capabilities.resources, undefined);
    assert.equal((server as any)._requestHandlers.has("server/discover"), false);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("mcp/server.ts carries the skill: createServer() serves tools, the canvas and the railway skill, with the pointer leading short instructions", async () => {
  const { createServer } = await import("../mcp/server.ts");
  const server = createServer();
  const instructions: string = (server as any)._instructions;
  assert.equal(instructions.match(/READ FIRST\./g)?.length, 1); // Registered once, by the server itself.
  assert.doesNotMatch(instructions, /Typical flow/); // The method lives in the skill, not twice.
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  const replies = new Map<number, any>();
  client.onmessage = message => {
    if ("id" in message) replies.set(message.id as number, message);
  };
  await server.connect(serverSide);
  await client.start();
  let id = 0;
  const call = async (method: string, params: object = {}): Promise<any> => {
    const mine = ++id;
    await client.send({ jsonrpc: "2.0", id: mine, method, params });
    for (let tries = 0; tries < 400 && !replies.has(mine); tries++) await new Promise(resolve => setTimeout(resolve, 5));
    return replies.get(mine);
  };
  try {
    const init = (await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "0" } })).result;
    assert.equal(init.instructions, instructions);
    assert.match(init.instructions, /^READ FIRST\./); // The pointer leads...
    assert.match(init.instructions, /skill:\/\/railway\/SKILL\.md: Develop against a Railway project/);
    assert.match(init.instructions, /\n\nRuns a Railway project/); // ...and the server's own instructions follow.
    // 2050, was 1900: one sentence was added that sends a thread picking work up again to railway_status (templates, S7).
    assert.ok(init.instructions.length < 2050, `instructions are ${init.instructions.length} characters`);
    assert.ok(init.capabilities.extensions[EXTENSION_ID]);
    assert.ok((await call("tools/list")).result.tools.some((tool: any) => tool.name === "railway_up"));
    const resources = (await call("resources/list")).result.resources.map((resource: any) => resource.uri);
    assert.ok(resources.includes("skill://railway/SKILL.md") && resources.some((uri: string) => uri.startsWith("ui://")), resources.join(", "));
    const canvas = resources.find((uri: string) => uri.startsWith("ui://"));
    assert.match((await call("resources/read", { uri: canvas })).result.contents[0].mimeType, /text\/html/); // The canvas still reads.
    const entry = (await call("skills/list")).result.skills[0];
    const read = (await call("resources/read", { uri: "skill://railway/SKILL.md" })).result.contents[0].text;
    assert.equal(digestOf(new TextEncoder().encode(read)), entry.resources[0].digest);
    assert.deepEqual(parseSkillFile(read).frontmatter, entry.frontmatter); // What a host compares before it loads the skill.
    assert.ok((await call("resources/read", { uri: "skill://railway/references/slices.md" })).result.contents[0].text.includes("worked examples"));
  } finally {
    await server.close();
  }
});

test("RAILWAY_MCP_SKILL=0 leaves the skill out: the control for a with/without comparison", async () => {
  const { createServer } = await import("../mcp/server.ts");
  process.env.RAILWAY_MCP_SKILL = "0";
  try {
    const server = createServer();
    assert.doesNotMatch((server as any)._instructions, /READ FIRST|skill:\/\//);
    assert.equal((server as any)._capabilities.extensions, undefined);
  } finally {
    delete process.env.RAILWAY_MCP_SKILL;
  }
});
