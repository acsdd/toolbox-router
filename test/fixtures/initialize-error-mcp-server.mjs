import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { InitializeRequestSchema } from "@modelcontextprotocol/sdk/types.js";

writeFileSync(join(process.env.TOOLBOX_MCP_HOME, "initialize-error.pid"), String(process.pid));
const server = new Server(
  { name: "toolbox-router-initialize-error", version: "1.0.0" },
  { capabilities: {} },
);
server.setRequestHandler(InitializeRequestSchema, async () => {
  throw new McpError(ErrorCode.InvalidParams, "fake initialize failure");
});
await server.connect(new StdioServerTransport());
process.stdin.resume();
// Ignore EOF so the router must retain and terminate the spawned process even
// after the MCP SDK clears its transport process reference on initialize failure.
setInterval(() => {}, 1_000);
