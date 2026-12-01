import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const home = process.env.TOOLBOX_MCP_HOME;
const server = new Server({ name: "toolbox-router-slow-list", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => {
  writeFileSync(join(home, "list-entered"), String(process.pid));
  while (!existsSync(join(home, "list-release"))) await delay(10);
  return {
    tools: [{
      name: "system_stats",
      description: "Delayed fake system stats",
      inputSchema: { type: "object", properties: {} },
    }],
  };
});
await server.connect(new StdioServerTransport());
process.stdin.on("end", () => {
  void server.close().finally(() => process.exit(0));
});
