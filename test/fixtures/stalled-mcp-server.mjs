import { writeFileSync } from "node:fs";
import { join } from "node:path";

writeFileSync(join(process.env.TOOLBOX_MCP_HOME, "stalled.pid"), String(process.pid));
process.stdin.resume();
// Deliberately ignore EOF so shutdown tests must terminate an uncooperative child.
setInterval(() => {}, 1_000);
