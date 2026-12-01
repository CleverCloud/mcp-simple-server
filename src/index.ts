#!/usr/bin/env node

import { Console } from "node:console";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createClient } from "./client/create-client.ts";
import { getConfig } from "./config.ts";
import { registerDocTool } from "./tools/doc.ts";
import { registerExecuteTool } from "./tools/execute.ts";
import { createTextResult, inspectSafely, maskToken } from "./tools/result.ts";
import { registerSearchTool } from "./tools/search.ts";

const pkgPath = join(import.meta.dirname, "../package.json");
const { name, version } = JSON.parse(readFileSync(pkgPath, "utf-8"));

async function main() {
  // The MCP messages go over stdout: whatever else logs to the console, such as
  // the debug mode of the client or the executed code, goes to stderr instead.
  // The methods are replaced on the console itself, which `node:console` gives too.
  const toStderr = new Console({ stdout: process.stderr, stderr: process.stderr });
  for (const [name, method] of Object.entries(toStderr)) {
    if (typeof method === "function") Object.assign(console, { [name]: method });
  }

  const config = getConfig();
  const client = createClient(config);

  // Code run by the execute tool may leave rejected promises behind, for instance
  // once it timed out: they are logged rather than allowed to stop the server
  process.on("unhandledRejection", (reason) => {
    const description = maskToken(inspectSafely(reason), config.apiToken);
    console.error(`Ignored unhandled rejection: ${description.slice(0, 2_000)}`);
  });
  // It may also throw outside of its own flow, from a timer or a stream
  // listener: Node.js would print the error, token included, and exit. The
  // whole error is logged, as it may come from the server's own code too.
  process.on("uncaughtException", (error) => {
    console.error(`Ignored uncaught exception: ${maskToken(inspectSafely(error), config.apiToken)}`);
  });

  const server = new McpServer({ name, version });

  const textResult = createTextResult(config);
  registerSearchTool(server, textResult);
  registerExecuteTool(server, textResult, client, config);
  registerDocTool(server, textResult, config);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error: unknown) => {
  console.error("Fatal error:", error instanceof Error ? error.message : error);
  process.exit(1);
});
