#!/usr/bin/env node
// A minimal MCP server that serves skills through mcp/skills.ts and one
// trivial tool. test/t3/skill.ts uses it to prove that an agent receives a
// skill from an MCP server; it can also serve the real skills next to the
// railway tools until mcp/server.ts registers them itself.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/t3/skill-server.mjs
//
// Environment:
//   SKILL_DIR        folder whose subfolders are skills (default: mcp/skill)
//   SKILL_EXTENSION  "0" leaves the MCP skills extension undeclared and unserved
//   SKILL_POINTER    "0" leaves the skills out of the server instructions
//   SKILL_MODERN     "0" refuses protocol 2026-07-28 (server/discover), as an SDK v1 server does
//   SKILL_LOG        file that gets one JSON line per message received from the client
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { EXTENSION_ID, registerSkills } from "../../mcp/skills.ts";

const on = name => process.env[name] !== "0";
const dir = process.env.SKILL_DIR || join(import.meta.dirname, "..", "..", "mcp", "skill");
const log = process.env.SKILL_LOG;

const TOOL = { name: "skill_server_ping", description: "Answers pong. Only shows that this server is connected.", inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } };

const server = new Server({ name: "skill-server", version: "0.1.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [TOOL] }));
server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: "pong" }] }));
registerSkills(server, { dir, extension: on("SKILL_EXTENSION"), pointer: on("SKILL_POINTER"), modern: on("SKILL_MODERN") });

const transport = new StdioServerTransport();
await server.connect(transport);
if (log) {
  // Wrapped after connect, which is when the SDK installs its own handler.
  const deliver = transport.onmessage;
  transport.onmessage = (message, extra) => {
    if (message && typeof message === "object" && "method" in message) {
      const meta = message.params?._meta ?? {};
      const client = message.params?.clientInfo ?? meta["io.modelcontextprotocol/clientInfo"];
      const record = {
        at: new Date().toISOString(),
        method: message.method,
        ...(typeof message.params?.uri === "string" ? { uri: message.params.uri } : {}),
        ...(typeof message.params?.name === "string" ? { name: message.params.name } : {}),
        ...(typeof (message.params?.protocolVersion ?? meta["io.modelcontextprotocol/protocolVersion"]) === "string" ? { protocolVersion: message.params?.protocolVersion ?? meta["io.modelcontextprotocol/protocolVersion"] } : {}),
        ...(typeof client?.name === "string" ? { client: `${client.name} ${client.version ?? ""}`.trim() } : {}),
        ...(meta["io.modelcontextprotocol/clientCapabilities"]?.extensions?.[EXTENSION_ID] !== undefined ? { clientDeclaresSkills: true } : {}),
      };
      try {
        appendFileSync(log, `${JSON.stringify(record)}\n`);
      } catch {
        // The log is evidence for the harness, never a reason to fail a request.
      }
    }
    deliver?.(message, extra);
  };
}
