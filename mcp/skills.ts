// Serves agent skills from an MCP server, so one install gives an agent the
// tools, the views and the instructions for using them.
//
//   import { registerSkills } from "./skills.ts";
//   registerSkills(server, { dir: join(import.meta.dirname, "skill") });   // before server.connect()
//
// Every folder under `dir` that holds a SKILL.md is one skill. Two delivery
// routes are served at once, because hosts differ in what they support:
//
// 1. The MCP skills extension (SEP-2640, `io.modelcontextprotocol/skills`):
//    `skills/list`, `skills/get`, `resources/directory/read`, and each file as
//    a `skill://<name>/<path>` resource. Claude Code only asks for these over
//    protocol version 2026-07-28 ("modern", no initialize handshake), so with
//    `modern: true` this module also answers `server/discover` on behalf of
//    an SDK v1 server and marks results `resultType: "complete"`.
// 2. A pointer at the head of the server's `instructions` (the SEP's
//    baseline, "Pointer from Server Instructions"): it names each skill, says
//    when it applies and tells the agent to read `skill://<name>/SKILL.md`
//    with its ordinary MCP resource reader before its first tool call. This works on any host that shows server instructions
//    to the model and lets it read resources.
//
// The pure parts (parsing, the manifest, the handlers' results) are exported
// and unit-tested in test/mcp-skill.test.ts.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import * as z from "zod";

export const EXTENSION_ID = "io.modelcontextprotocol/skills";
export const MODERN_PROTOCOL_VERSION = "2026-07-28";
export const DIRECTORY_MIME_TYPE = "inode/directory";
/** SEP-2640 limits: what every conforming host accepts for one skill. */
export const MAX_FILES_PER_SKILL = 512;
export const MAX_BYTES_PER_SKILL = 16 * 1024 * 1024;
const INVALID_PARAMS = -32602;
const PROTOCOL_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

export type Frontmatter = Record<string, string | Record<string, string>>;

export interface SkillFile {
  /** Path inside the skill folder, `/`-separated. */
  path: string;
  uri: string;
  bytes: Buffer;
  /** `sha256:<64 lowercase hex>` of the raw bytes. */
  digest: string;
  size: number;
  mimeType: string;
}

export interface Skill {
  name: string;
  description: string;
  /** URI of the skill's SKILL.md: its identity within this server. */
  uri: string;
  /** URI of the skill's folder (no trailing slash). */
  root: string;
  frontmatter: Frontmatter;
  files: SkillFile[];
}

/** One entry of `skills/list`, and the `skill` of `skills/get`. */
export interface SkillEntry {
  uri: string;
  frontmatter: Frontmatter;
  resources: Array<{ uri: string; digest: string; size: number }>;
}

export interface ResourceInfo {
  uri: string;
  name: string;
  mimeType: string;
  description?: string;
  size?: number;
}

export class SkillError extends Error {
  code: number;
  data?: unknown;
  constructor(message: string, code = INVALID_PARAMS, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

// ---- frontmatter -----------------------------------------------------------

/** A plain YAML scalar that every YAML parser reads as this same string. */
function plainScalar(raw: string, where: string): string {
  const value = raw.trim();
  if (value.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Reported below.
    }
    throw new Error(`${where}: a double-quoted value must be one valid JSON string`);
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) throw new Error(`${where}: unterminated single-quoted value`);
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value === "") throw new Error(`${where}: empty value`);
  // Anything a YAML parser could read as something other than this string is
  // refused rather than guessed at: the host compares its own parse of the
  // file with the frontmatter this server lists, and a mismatch drops the skill.
  if (/^(?:true|false|yes|no|on|off|null|~)$/i.test(value) || /^[-+]?(?:\d|\.\d|\.inf|\.nan)/i.test(value)) throw new Error(`${where}: quote this value so that it is read as text`);
  if (/^[-?:,[\]{}#&*!|>%@`]/.test(value) || /:\s|:$|\s#/.test(value)) throw new Error(`${where}: quote this value (it has YAML punctuation)`);
  return value;
}

/**
 * Reads the frontmatter of a SKILL.md: `key: value` lines, plus one level of
 * nesting (`metadata:` followed by indented `key: value` lines). That is all
 * the Agent Skills fields need. Anything else throws, because a frontmatter
 * this reads differently from the host's YAML parser makes the host refuse
 * the skill.
 */
export function parseSkillFile(text: string): { frontmatter: Frontmatter; body: string } {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") throw new Error('SKILL.md must open with a "---" line');
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (end === -1) throw new Error('SKILL.md frontmatter has no closing "---" line');
  const frontmatter: Frontmatter = {};
  let parent: Record<string, string> | undefined;
  for (const line of lines.slice(1, end)) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const match = /^(\s*)([A-Za-z0-9_.\/-]+):(.*)$/.exec(line);
    if (!match) throw new Error(`frontmatter line not understood: ${line.trim()}`);
    const [, indent, key, rest] = match as unknown as [string, string, string, string];
    if (indent.length > 0) {
      if (!parent) throw new Error(`frontmatter line is indented under nothing: ${line.trim()}`);
      parent[key] = plainScalar(rest, key);
      continue;
    }
    if (key in frontmatter) throw new Error(`frontmatter key appears twice: ${key}`);
    if (rest.trim() === "") {
      parent = {};
      frontmatter[key] = parent;
    } else {
      parent = undefined;
      frontmatter[key] = plainScalar(rest, key);
    }
  }
  return { frontmatter, body: lines.slice(end + 1).join("\n").replace(/^\n+/, "") };
}

/** The Agent Skills naming rule: lowercase letters, digits and single hyphens, at most 64 characters. */
export const isSkillName = (name: string): boolean => name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);

// ---- loading ---------------------------------------------------------------

const MIME_TYPES: Record<string, string> = {
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".ts": "text/x-typescript",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".py": "text/x-python",
  ".sh": "text/x-shellscript",
  ".html": "text/html",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
const TEXT_TYPE = /^text\/|^application\/(?:json|yaml)$|^image\/svg\+xml$/;

export const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** Builds a skill from its files (path inside the folder → bytes). Throws when it is not a valid skill. */
export function buildSkill(folder: string, files: Map<string, Uint8Array>): Skill {
  const main = files.get("SKILL.md");
  if (!main) throw new Error(`${folder}: no SKILL.md`);
  const { frontmatter } = parseSkillFile(Buffer.from(main).toString("utf8"));
  const { name, description } = frontmatter;
  if (typeof name !== "string" || !isSkillName(name)) throw new Error(`${folder}: frontmatter "name" must be lowercase letters, digits and hyphens, at most 64 characters`);
  if (name !== folder) throw new Error(`${folder}: frontmatter name "${name}" must equal the folder name`);
  if (typeof description !== "string" || description.length === 0 || description.length > 1024) throw new Error(`${folder}: frontmatter "description" must be 1 to 1024 characters`);
  const root = `skill://${name}`;
  const built = [...files.entries()]
    .sort(([a], [b]) => (a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : a < b ? -1 : a > b ? 1 : 0))
    .map(([path, bytes]): SkillFile => ({ path, uri: `${root}/${path}`, bytes: Buffer.from(bytes), digest: digestOf(bytes), size: bytes.byteLength, mimeType: MIME_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream" }));
  const total = built.reduce((sum, file) => sum + file.size, 0);
  if (built.length > MAX_FILES_PER_SKILL) throw new Error(`${folder}: ${built.length} files, over the limit of ${MAX_FILES_PER_SKILL}`);
  if (total > MAX_BYTES_PER_SKILL) throw new Error(`${folder}: ${total} bytes, over the limit of ${MAX_BYTES_PER_SKILL}`);
  return { name, description, uri: `${root}/SKILL.md`, root, frontmatter, files: built };
}

function readFolder(dir: string, prefix = "", into = new Map<string, Uint8Array>()): Map<string, Uint8Array> {
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith(".")) continue;
    const full = join(dir, name);
    const stat = lstatSync(full); // Links are not followed: a skill serves only what is in its folder.
    if (stat.isDirectory()) readFolder(full, `${prefix}${name}/`, into);
    else if (stat.isFile()) into.set(`${prefix}${name}`, readFileSync(full));
  }
  return into;
}

/** Every folder directly under `dir` that holds a SKILL.md. A folder that is not a valid skill throws. */
export function loadSkills(dir: string, rewrite?: (path: string, bytes: Uint8Array) => Uint8Array): Skill[] {
  if (!existsSync(dir)) return [];
  const folder = (path: string): Map<string, Uint8Array> => (rewrite ? new Map([...readFolder(path)].map(([name, bytes]) => [name, rewrite(name, bytes)])) : readFolder(path));
  return readdirSync(dir)
    .sort()
    .filter(name => !name.startsWith(".") && lstatSync(join(dir, name)).isDirectory() && existsSync(join(dir, name, "SKILL.md")))
    .map(name => buildSkill(name, folder(join(dir, name))));
}

// ---- what the server answers ----------------------------------------------

export const skillEntry = (skill: Skill): SkillEntry => ({ uri: skill.uri, frontmatter: skill.frontmatter, resources: skill.files.map(({ uri, digest, size }) => ({ uri, digest, size })) });

export const listSkills = (skills: Skill[]): { skills: SkillEntry[] } => ({ skills: skills.map(skillEntry) });

export function getSkill(skills: Skill[], uri: unknown): { skill: SkillEntry } {
  const skill = skills.find(candidate => candidate.uri === uri);
  if (!skill) throw new SkillError(`No skill at ${String(uri)}: pass the URI of a skill's SKILL.md, as skills/list gives it`);
  return { skill: skillEntry(skill) };
}

/** True for any URI inside a skill's folder, served or not. */
export const isSkillUri = (skills: Skill[], uri: unknown): boolean => typeof uri === "string" && skills.some(skill => uri === skill.root || uri.startsWith(`${skill.root}/`));

const findFile = (skills: Skill[], uri: unknown): { skill: Skill; file: SkillFile } | undefined => {
  for (const skill of skills) {
    const file = skill.files.find(candidate => candidate.uri === uri);
    if (file) return { skill, file };
  }
  return undefined;
};

/** The `resources/read` result for one skill file, or undefined when the URI is not a served file. */
export function readSkillResource(skills: Skill[], uri: unknown): { contents: Array<{ uri: string; mimeType: string; text?: string; blob?: string }> } | undefined {
  const found = findFile(skills, uri);
  if (!found) return undefined;
  const { file } = found;
  return { contents: [{ uri: file.uri, mimeType: file.mimeType, ...(TEXT_TYPE.test(file.mimeType) ? { text: file.bytes.toString("utf8") } : { blob: file.bytes.toString("base64") }) }] };
}

const fileInfo = (skill: Skill, file: SkillFile): ResourceInfo =>
  file.path === "SKILL.md" ? { uri: file.uri, name: skill.name, description: skill.description, mimeType: file.mimeType, size: file.size } : { uri: file.uri, name: file.path.split("/").at(-1)!, mimeType: file.mimeType, size: file.size };

/** What `resources/list` gains: each skill's SKILL.md. Supporting files are reached from it. */
export const skillResources = (skills: Skill[]): ResourceInfo[] => skills.map(skill => fileInfo(skill, skill.files[0]!));

/** The `resources/directory/read` result: the direct children of a skill folder or one of its subfolders. */
export function readSkillDirectory(skills: Skill[], uri: unknown): { resources: ResourceInfo[] } {
  const skill = typeof uri === "string" ? skills.find(candidate => uri === candidate.root || uri.startsWith(`${candidate.root}/`)) : undefined;
  if (!skill || typeof uri !== "string") throw new SkillError(`No directory at ${String(uri)}`);
  const prefix = uri === skill.root ? "" : `${uri.slice(skill.root.length + 1)}/`;
  const inside = skill.files.filter(file => file.path.startsWith(prefix));
  if (inside.length === 0 || skill.files.some(file => `${file.path}/` === prefix)) throw new SkillError(`No directory at ${uri}`);
  const children = new Map<string, ResourceInfo>();
  for (const file of inside) {
    const [head, ...rest] = file.path.slice(prefix.length).split("/") as [string, ...string[]];
    if (rest.length === 0) children.set(head, fileInfo(skill, file));
    else if (!children.has(head)) children.set(head, { uri: `${skill.root}/${prefix}${head}`, name: head, mimeType: DIRECTORY_MIME_TYPE });
  }
  return { resources: [...children.values()] };
}

/**
 * The paragraph put at the head of the server's `instructions`: for a host
 * that does not load MCP skills itself, this is how the agent learns a skill
 * exists and when to read it. It carries the description only, never the
 * body, so the skill is still loaded on demand. It is worded as a first step,
 * not as background: an agent that already knows the tool names otherwise
 * goes straight to them.
 */
export function skillPointer(skills: Skill[]): string {
  if (skills.length === 0) return "";
  const lines = skills.map(skill => `- ${skill.uri}: ${skill.description.length > 400 ? `${skill.description.slice(0, 397)}...` : skill.description}`);
  return `READ FIRST. This server carries ${skills.length === 1 ? "a skill" : "skills"}: the working method for its tools. Before your first call to any tool of this server, read the SKILL.md that matches the task and follow it: it decides what a good result is; the tool descriptions alone do not. It is an MCP resource of THIS server, not an installed skill (a Skill tool does not know it) and not a file on disk: read it with your MCP resource reader (in Claude Code: ReadMcpResourceTool, with this server's name and the URI below; load that tool first if it is deferred). Then use this server's tools for the job. Paths it mentions are relative to the same skill:// folder.\n${lines.join("\n")}`;
}

/** A modern (per-request `_meta`) request names its protocol version; a legacy one does not. */
export const isModernRequest = (request: { params?: { _meta?: Record<string, unknown> } }): boolean => typeof request.params?._meta?.[PROTOCOL_VERSION_KEY] === "string";

// ---- wiring into an SDK v1 server -----------------------------------------

export interface RegisterOptions {
  /** Folder whose subfolders are the skills. */
  dir: string;
  /** Applied to each file's bytes as it is loaded (path inside the skill's folder): the same skill, said for where the server runs. */
  rewrite?: (path: string, bytes: Uint8Array) => Uint8Array;
  /** Declare and serve the skills extension. Default true. */
  extension?: boolean;
  /**
   * Answer `server/discover`, so a host can speak protocol 2026-07-28 to this
   * server. Claude Code asks for `skills/list` only over that protocol, so the
   * extension reaches it only with this on. Default false, because it moves
   * the whole connection (tools and views too) to the newer protocol: turn it
   * on once the server's other behaviour has been re-proven that way.
   */
  modern?: boolean;
  /** Add the pointer paragraph to the server's instructions. Default true. */
  pointer?: boolean;
}

type Handler = (request: any, extra: any) => Promise<any>;
/** The parts of the SDK's Server this module reaches into. They are private in SDK v1: checked at registration. */
interface ServerInternals {
  _requestHandlers: Map<string, Handler>;
  _instructions?: string;
  _serverInfo: { name: string; version: string };
  _capabilities: Record<string, unknown>;
}

const request = (method: string) => z.object({ method: z.literal(method), params: z.looseObject({}).optional() });

/**
 * Adds the skills under `options.dir` to `server`. Call it after the server's
 * own handlers are set and before `server.connect()`: an existing
 * `resources/list` or `resources/read` handler is kept and still answers for
 * every URI that is not a skill's.
 */
export function registerSkills(server: Server, options: RegisterOptions): { skills: Skill[]; instructions: string } {
  const skills = loadSkills(options.dir, options.rewrite);
  const internals = server as unknown as ServerInternals;
  if (!(internals._requestHandlers instanceof Map) || typeof internals._serverInfo !== "object" || typeof internals._capabilities !== "object") throw new Error("registerSkills: this @modelcontextprotocol/sdk version keeps its handlers somewhere else; update mcp/skills.ts");
  if (skills.length === 0) return { skills, instructions: internals._instructions ?? "" };
  const extension = options.extension !== false;

  server.registerCapabilities({ resources: {}, ...(extension ? { extensions: { [EXTENSION_ID]: { directoryRead: true } } } : {}) });
  if (options.pointer !== false) internals._instructions = [skillPointer(skills), internals._instructions].filter(Boolean).join("\n\n");

  const priorList = internals._requestHandlers.get("resources/list");
  const priorRead = internals._requestHandlers.get("resources/read");
  internals._requestHandlers.set("resources/list", async (incoming, extra) => {
    const prior = priorList ? await priorList(incoming, extra) : { resources: [] };
    // Only the last page of the server's own list gains the skills.
    return prior.nextCursor ? prior : { ...prior, resources: [...(prior.resources ?? []), ...skillResources(skills)] };
  });
  internals._requestHandlers.set("resources/read", async (incoming, extra) => {
    const uri = incoming.params?.uri;
    const mine = readSkillResource(skills, uri);
    if (mine) return mine;
    if (isSkillUri(skills, uri) || !priorRead) throw new SkillError(`Resource not found: ${String(uri)}`);
    return priorRead(incoming, extra);
  });
  if (extension) {
    server.setRequestHandler(request("skills/list"), async () => listSkills(skills));
    server.setRequestHandler(request("skills/get"), async incoming => getSkill(skills, incoming.params?.uri));
    server.setRequestHandler(request("resources/directory/read"), async incoming => readSkillDirectory(skills, incoming.params?.uri));
  }

  if (options.modern === true) {
    server.setRequestHandler(request("server/discover"), async incoming => {
      const asked = incoming.params?._meta?.[PROTOCOL_VERSION_KEY];
      if (asked !== MODERN_PROTOCOL_VERSION) throw new SkillError("Unsupported protocol version", UNSUPPORTED_PROTOCOL_VERSION, { supported: [MODERN_PROTOCOL_VERSION], requested: asked });
      return { supportedVersions: [MODERN_PROTOCOL_VERSION], capabilities: internals._capabilities, ...(internals._instructions ? { instructions: internals._instructions } : {}) };
    });
    // A modern result names its type and its server. The server's own
    // handlers were written for the handshake protocol, so every handler's
    // result is completed here when the request was a modern one.
    for (const [method, handler] of internals._requestHandlers) {
      internals._requestHandlers.set(method, async (incoming, extra) => {
        const result = await handler(incoming, extra);
        if (!isModernRequest(incoming) || typeof result !== "object" || result === null) return result;
        return { resultType: "complete", ...result, _meta: { [SERVER_INFO_KEY]: internals._serverInfo, ...result._meta } };
      });
    }
  }
  return { skills, instructions: internals._instructions ?? "" };
}
