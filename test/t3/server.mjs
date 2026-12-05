#!/usr/bin/env node
// A minimal stdio MCP server with one MCP App (SEP-1865, protocol 2026-01-26).
//
// The tool `demo_canvas` links to a `ui://` resource through
// `_meta.ui.resourceUri`; a host that implements MCP Apps reads that resource
// (mime `text/html;profile=mcp-app`), shows it in a sandboxed iframe and
// forwards the tool result to it over postMessage. The page carries no data
// of its own: the nonce it prints arrives only in the tool result, so seeing
// the nonce in the frame proves the host -> app data path.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const RESOURCE_URI = "ui://demo/canvas.html";
const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";
const NONCE = process.env.DEMO_CANVAS_NONCE ?? "no-nonce";

const server = new Server({ name: "demo-canvas", version: "0.1.0" }, { capabilities: { tools: {}, resources: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "demo_canvas",
      title: "Demo canvas",
      description: "Shows the project's services as a canvas of cards. Takes no arguments.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      // The second key is the deprecated flat form older hosts still read.
      _meta: { ui: { resourceUri: RESOURCE_URI }, "ui/resourceUri": RESOURCE_URI },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async request => {
  if (request.params.name !== "demo_canvas") throw new Error(`unknown tool ${request.params.name}`);
  const structuredContent = {
    nonce: NONCE,
    services: [
      { name: "web", kind: "service", status: "running", detail: "web.localhost" },
      { name: "api", kind: "service", status: "running", detail: "api.localhost" },
      { name: "postgres", kind: "database", status: "healthy", detail: "5432" },
    ],
  };
  return {
    content: [{ type: "text", text: `Canvas shown with 3 services (web, api, postgres). nonce=${NONCE}` }],
    structuredContent,
  };
});

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [{ uri: RESOURCE_URI, name: "Demo canvas", mimeType: RESOURCE_MIME_TYPE }],
}));

server.setRequestHandler(ReadResourceRequestSchema, async request => {
  if (request.params.uri !== RESOURCE_URI) throw new Error(`unknown resource ${request.params.uri}`);
  return {
    contents: [
      {
        uri: RESOURCE_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: readFileSync(join(import.meta.dirname, "app.html"), "utf8"),
        _meta: { ui: { prefersBorder: true } },
      },
    ],
  };
});

await server.connect(new StdioServerTransport());
