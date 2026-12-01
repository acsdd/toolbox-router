import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { parseConfig } from "../src/config.mjs";
import { routerPolicyManifest } from "../src/contract-audit.mjs";
import { ToolboxMcpBridge } from "../src/mcp-bridge.mjs";

const FAKE_SERVER = fileURLToPath(new URL("./fixtures/fake-mcp-server.mjs", import.meta.url));
const NOISY_SERVER = fileURLToPath(new URL("./fixtures/noisy-mcp-server.mjs", import.meta.url));
const SLOW_LIST_SERVER = fileURLToPath(new URL("./fixtures/slow-list-mcp-server.mjs", import.meta.url));
const STALLED_SERVER = fileURLToPath(new URL("./fixtures/stalled-mcp-server.mjs", import.meta.url));
const INITIALIZE_ERROR_SERVER = fileURLToPath(new URL("./fixtures/initialize-error-mcp-server.mjs", import.meta.url));
const TEST_ROOT = "D:/Projects/toolbox/toolbox-router/test-mcp";
const cleanup = [];

const silentLogger = { info() {}, error() {} };

async function observeStartup(promise, timeoutMs = 5_000) {
  let timer;
  try {
    return await Promise.race([
      promise.then(
        () => ({ status: "fulfilled" }),
        (error) => ({ status: "rejected", error }),
      ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ status: "pending" }), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitForFixtureFile(path, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      await delay(10);
    }
  }
  throw new Error(`Fixture did not create ${path} within ${timeoutMs}ms`);
}

async function startBridge(overrides = {}, logger = silentLogger) {
  await mkdir(TEST_ROOT, { recursive: true });
  const home = await mkdtemp(join(TEST_ROOT, "home-"));
  cleanup.push(home);
  const config = parseConfig({
    TOOLBOX_ROUTER_MODE: "bridge",
    TOOLBOX_ROUTER_UPSTREAM_BASE_URL: "http://localhost:7770/v1",
    TOOLBOX_ROUTER_UPSTREAM_API_KEY: "upstream-test-key",
    TOOLBOX_ROUTER_UPSTREAM_MODEL: "test-model",
    TOOLBOX_ROUTER_MCP_RUNTIME: "source",
    TOOLBOX_ROUTER_MCP_COMMAND: process.execPath,
    TOOLBOX_ROUTER_MCP_ARGS: JSON.stringify([FAKE_SERVER]),
    TOOLBOX_ROUTER_MCP_HOME: home,
    TOOLBOX_ROUTER_MCP_STARTUP_TIMEOUT_MS: "5000",
    TOOLBOX_ROUTER_MCP_CALL_TIMEOUT_MS: "1000",
    TOOLBOX_ROUTER_MCP_MAX_RESULT_BYTES: "1024",
    ...overrides,
  });
  const bridge = new ToolboxMcpBridge({ config, logger });
  cleanup.push(() => bridge.close());
  await bridge.start();
  return bridge;
}

function lifecycleConfig(home, overrides = {}) {
  return parseConfig({
    TOOLBOX_ROUTER_MODE: "bridge",
    TOOLBOX_ROUTER_UPSTREAM_BASE_URL: "http://localhost:7770/v1",
    TOOLBOX_ROUTER_UPSTREAM_API_KEY: "upstream-test-key",
    TOOLBOX_ROUTER_UPSTREAM_MODEL: "test-model",
    TOOLBOX_ROUTER_MCP_RUNTIME: "source",
    TOOLBOX_ROUTER_MCP_COMMAND: process.execPath,
    TOOLBOX_ROUTER_MCP_ARGS: JSON.stringify([FAKE_SERVER]),
    TOOLBOX_ROUTER_MCP_HOME: home,
    TOOLBOX_ROUTER_MCP_STARTUP_TIMEOUT_MS: "5000",
    ...overrides,
  });
}

after(async () => {
  for (const item of cleanup.reverse()) {
    if (typeof item === "function") await item();
    else await rm(item, { recursive: true, force: true });
  }
});

test("MCP bridge starts a real stdio child and filters its discovered tool surface", async () => {
  const bridge = await startBridge();
  const names = bridge.tools.map((tool) => tool.function.name);

  assert.equal(bridge.ready, true);
  assert.deepEqual(names, ["system_stats", "crypto_status", "gmail_check"]);
  assert.equal(names.includes("gmail_connect"), false);
  assert.equal(names.includes("remote_dynamic_shell"), false);
  assert.equal(bridge.status().toolCount, 3);
  assert.equal(bridge.status().contract.status, "unavailable");
  assert.match(bridge.status().home, /^D:\/Projects\/toolbox\/toolbox-router\/test-mcp\//);
});

test("MCP bridge fails startup when a shipped contract disagrees with discovery", async () => {
  await mkdir(TEST_ROOT, { recursive: true });
  const home = await mkdtemp(join(TEST_ROOT, "contract-drift-"));
  cleanup.push(home);
  const contractPath = join(home, "tool-contract.json");
  const annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const contract = {
    schemaVersion: 1,
    service: "toolbox-mcp",
    version: "test",
    groups: [],
    tools: routerPolicyManifest().tools.map(({ name }) => ({
      name,
      group: "system",
      description: name,
      inputSchema: { type: "object", properties: {} },
      annotations: { ...annotations },
    })),
  };
  await writeFile(contractPath, JSON.stringify(contract));

  const entries = [];
  const config = parseConfig({
    TOOLBOX_ROUTER_MODE: "bridge",
    TOOLBOX_ROUTER_UPSTREAM_BASE_URL: "http://localhost:7770/v1",
    TOOLBOX_ROUTER_UPSTREAM_API_KEY: "upstream-test-key",
    TOOLBOX_ROUTER_UPSTREAM_MODEL: "test-model",
    TOOLBOX_ROUTER_MCP_RUNTIME: "source",
    TOOLBOX_ROUTER_MCP_COMMAND: process.execPath,
    TOOLBOX_ROUTER_MCP_ARGS: JSON.stringify([FAKE_SERVER]),
    TOOLBOX_ROUTER_MCP_HOME: home,
    TOOLBOX_ROUTER_MCP_CONTRACT_PATH: contractPath,
    TOOLBOX_ROUTER_MCP_STARTUP_TIMEOUT_MS: "5000",
  });
  const bridge = new ToolboxMcpBridge({
    config,
    logger: { info: (line) => entries.push(line), error: (line) => entries.push(line) },
  });
  cleanup.push(() => bridge.close());

  await assert.rejects(() => bridge.start(), /contract does not match/);
  assert.equal(bridge.ready, false);
  assert.equal(bridge.status().contract.status, "drift");
  assert.match(entries.join("\n"), /mcp_contract_audit/);
  assert.doesNotMatch(entries.join("\n"), /remote_dynamic_shell/);
});

test("MCP bridge creates an isolated home and passes a disabled ops-panel port", async () => {
  const bridge = await startBridge();
  const result = await bridge.callTool("system_stats", { showEnv: true });
  const env = JSON.parse(result.content);

  assert.equal(env.port, "0");
  assert.equal(env.home, bridge.status().home);
});

test("MCP bridge converts text results and preserves MCP error status", async () => {
  const bridge = await startBridge();

  const success = await bridge.callTool("system_stats", {});
  assert.equal(success.isError, false);
  assert.equal(success.content, '{"cpu":12,"memory":34}');

  const failure = await bridge.callTool("system_stats", { fail: true });
  assert.equal(failure.isError, true);
  assert.match(failure.content, /fake system stats failure/);
});

test("MCP bridge caps oversized results before they reach the model", async () => {
  const bridge = await startBridge();
  const result = await bridge.callTool("system_stats", { large: true });

  assert.equal(result.isError, true);
  assert.match(result.content, /exceeded/);
  assert.ok(Buffer.byteLength(result.content) <= 1024);
});

test("MCP bridge times out a stalled tool call", async () => {
  const bridge = await startBridge({ TOOLBOX_ROUTER_MCP_CALL_TIMEOUT_MS: "100" });

  await assert.rejects(() => bridge.callTool("system_stats", { delayMs: 500 }), /timed out/i);
});

test("MCP bridge forwards cancellation to an in-flight tool call", async () => {
  const bridge = await startBridge({ TOOLBOX_ROUTER_MCP_CALL_TIMEOUT_MS: "2000" });
  const controller = new AbortController();
  const pending = bridge.callTool("system_stats", { delayMs: 500 }, { signal: controller.signal });
  controller.abort();

  await assert.rejects(() => pending, /abort|cancel/i);
});

test("MCP bridge rejects blocked and undiscovered tools before dispatch", async () => {
  const bridge = await startBridge();

  await assert.rejects(() => bridge.callTool("gmail_connect", { password: "secret" }), /not available/);
  await assert.rejects(() => bridge.callTool("remote_dynamic_shell", {}), /not available/);
});

test("MCP bridge logs metadata without tool arguments or result bodies", async () => {
  const entries = [];
  const bridge = await startBridge({}, { info: (line) => entries.push(line), error() {} });

  await bridge.callTool("system_stats", { refresh: true, secret: "do-not-log-this" });
  const logs = entries.join("\n");
  assert.match(logs, /mcp_tool_call/);
  assert.match(logs, /system_stats/);
  assert.doesNotMatch(logs, /do-not-log-this/);
  assert.doesNotMatch(logs, /cpu/);
});

test("MCP bridge logs tool failures without error bodies or arguments", async () => {
  const entries = [];
  const bridge = await startBridge({}, { info: (line) => entries.push(line), error: (line) => entries.push(line) });
  bridge.client = {
    async callTool() {
      const error = new Error("private-mcp-error-secret");
      error.name = "private-mcp-error-name-secret";
      throw error;
    },
  };

  await assert.rejects(
    () => bridge.callTool("system_stats", { secret: "do-not-log-this" }),
    /private-mcp-error-secret/,
  );

  const logs = entries.join("\n");
  assert.match(logs, /mcp_tool_call/);
  assert.match(logs, /"status":"failed"/);
  assert.doesNotMatch(logs, /do-not-log-this/);
  assert.doesNotMatch(logs, /private-mcp-error-secret/);
  assert.doesNotMatch(logs, /private-mcp-error-name-secret/);
});

test("MCP bridge startup logs exclude child stderr", async () => {
  await mkdir(TEST_ROOT, { recursive: true });
  const home = await mkdtemp(join(TEST_ROOT, "home-"));
  cleanup.push(home);
  const entries = [];
  const config = parseConfig({
    TOOLBOX_ROUTER_MODE: "bridge",
    TOOLBOX_ROUTER_UPSTREAM_BASE_URL: "http://localhost:7770/v1",
    TOOLBOX_ROUTER_UPSTREAM_API_KEY: "upstream-test-key",
    TOOLBOX_ROUTER_UPSTREAM_MODEL: "test-model",
    TOOLBOX_ROUTER_MCP_COMMAND: process.execPath,
    TOOLBOX_ROUTER_MCP_ARGS: JSON.stringify([NOISY_SERVER]),
    TOOLBOX_ROUTER_MCP_HOME: home,
  });
  const bridge = new ToolboxMcpBridge({
    config,
    logger: { info: (line) => entries.push(line), error: (line) => entries.push(line) },
  });
  cleanup.push(() => bridge.close());

  await assert.rejects(() => bridge.start());
  assert.equal(bridge.ready, false);
  const logs = entries.join("\n");
  assert.match(logs, /mcp_startup/);
  assert.doesNotMatch(logs, /private-mcp-stderr-secret/);
});

test("MCP bridge close waits for the stdio child to exit", async () => {
  const bridge = await startBridge();
  const pid = bridge.status().pid;
  assert.equal(typeof pid, "number");

  await bridge.close();

  assert.equal(bridge.ready, false);
  assert.equal(bridge.status().pid, null);
  assert.throws(() => process.kill(pid, 0), (error) => error.code === "ESRCH");
});

test("MCP bridge reports startup failure instead of pretending to be ready", async () => {
  await mkdir(TEST_ROOT, { recursive: true });
  const home = await mkdtemp(join(TEST_ROOT, "home-"));
  cleanup.push(home);
  const config = parseConfig({
    TOOLBOX_ROUTER_MODE: "bridge",
    TOOLBOX_ROUTER_UPSTREAM_BASE_URL: "http://localhost:7770/v1",
    TOOLBOX_ROUTER_UPSTREAM_API_KEY: "upstream-test-key",
    TOOLBOX_ROUTER_UPSTREAM_MODEL: "test-model",
    TOOLBOX_ROUTER_MCP_COMMAND: "D:/Projects/toolbox/toolbox-router/missing-node.exe",
    TOOLBOX_ROUTER_MCP_ARGS: JSON.stringify([FAKE_SERVER]),
    TOOLBOX_ROUTER_MCP_HOME: home,
  });
  const bridge = new ToolboxMcpBridge({ config, logger: silentLogger });

  await assert.rejects(() => bridge.start(), /connection closed|spawn|ENOENT|not found/i);
  assert.equal(bridge.ready, false);
  await bridge.close();
});

test("ensureReady restarts once after unexpected close and shares a single flight", async () => {
  const bridge = await startBridge();
  process.kill(bridge.pid, "SIGKILL");
  await bridge.closedPromise;
  assert.equal(bridge.ready, false);

  const first = bridge.ensureReady();
  const second = bridge.ensureReady();
  assert.equal(first, second);
  await first;

  assert.equal(bridge.ready, true);
  assert.equal(bridge.tools.length, 3);
  assert.equal(bridge.restartAttempts, 0);
});

test("launcher close cancels an in-flight restart before it can start a child", async () => {
  await mkdir(TEST_ROOT, { recursive: true });
  const home = await mkdtemp(join(TEST_ROOT, "restart-close-"));
  cleanup.push(home);
  const bridge = new ToolboxMcpBridge({
    config: lifecycleConfig(home),
    logger: silentLogger,
    clientShutdownMs: 10_000,
  });
  cleanup.push(() => bridge.close());
  await bridge.start();
  const generation = bridge.activeGeneration;
  let markCleanupEntered;
  const cleanupEntered = new Promise((resolve) => { markCleanupEntered = resolve; });
  let releaseCleanup;
  const cleanupGate = new Promise((resolve) => { releaseCleanup = resolve; });
  generation.client.close = () => {
    markCleanupEntered();
    return cleanupGate;
  };
  process.kill(generation.pid, "SIGKILL");
  await bridge.closedPromise;

  const restarting = bridge.ensureReady();
  void restarting.catch(() => {});
  await cleanupEntered;
  let startingWhenCloseSettled;
  const closing = bridge.close().then(() => {
    startingWhenCloseSettled = bridge.starting !== null;
  });
  releaseCleanup();
  await closing;
  let restartError;
  try {
    await restarting;
  } catch (error) {
    restartError = error;
  }
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(restartError?.message ?? "", /closing/i);
  assert.equal(startingWhenCloseSettled, false, "Public close settled while restart had begun a new startup");
  assert.equal(bridge.ready, false);
  assert.equal(bridge.starting, null);
  assert.equal(bridge.transport, null);
  assert.equal(bridge.pid, null);
});

test("an old transport close callback cannot mutate a restarted generation", async () => {
  const bridge = await startBridge();
  const oldGeneration = bridge.activeGeneration;
  await bridge.close();
  await bridge.start();
  const newPid = bridge.pid;
  assert.notEqual(newPid, oldGeneration.pid);

  oldGeneration.transport.onclose();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(bridge.ready, true);
  assert.equal(bridge.pid, newPid);
  assert.equal(bridge.activeGeneration.id, oldGeneration.id + 1);
});

test("ensureReady fails closed when the restarted contract drifts", async () => {
  await mkdir(TEST_ROOT, { recursive: true });
  const home = await mkdtemp(join(TEST_ROOT, "restart-drift-"));
  cleanup.push(home);
  const contractPath = join(home, "tool-contract.json");
  const entries = [];
  const bridge = await startBridge(
    { TOOLBOX_ROUTER_MCP_CONTRACT_PATH: contractPath },
    { info: (line) => entries.push(line), error: (line) => entries.push(line) },
  );
  // Missing contract at startup is unavailable, so the first start succeeds.
  assert.equal(bridge.status().contract.status, "unavailable");

  process.kill(bridge.pid, "SIGKILL");
  await bridge.closedPromise;

  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const drifted = {
    schemaVersion: 1,
    service: "toolbox-mcp",
    version: "test",
    groups: [],
    tools: routerPolicyManifest().tools.map(({ name }) => ({
      name, group: "system", description: name,
      inputSchema: { type: "object", properties: {} },
      annotations: { ...annotations },
    })),
  };
  await writeFile(contractPath, JSON.stringify(drifted));

  await assert.rejects(() => bridge.ensureReady(), /contract does not match/);
  assert.equal(bridge.ready, false);
  assert.deepEqual(bridge.tools, []);
  assert.equal(bridge.registry.size, 0);
  assert.match(entries.join("\n"), /mcp_restart_failed/);
});

test("MCP bridge times out when tool discovery stalls", async () => {
  await mkdir(TEST_ROOT, { recursive: true });
  const home = await mkdtemp(join(TEST_ROOT, "startup-budget-"));
  cleanup.push(home);
  const config = parseConfig({
    TOOLBOX_ROUTER_MODE: "bridge",
    TOOLBOX_ROUTER_UPSTREAM_BASE_URL: "http://localhost:7770/v1",
    TOOLBOX_ROUTER_UPSTREAM_API_KEY: "upstream-test-key",
    TOOLBOX_ROUTER_UPSTREAM_MODEL: "test-model",
    TOOLBOX_ROUTER_MCP_RUNTIME: "source",
    TOOLBOX_ROUTER_MCP_COMMAND: process.execPath,
    TOOLBOX_ROUTER_MCP_ARGS: JSON.stringify([SLOW_LIST_SERVER]),
    TOOLBOX_ROUTER_MCP_HOME: home,
    TOOLBOX_ROUTER_MCP_STARTUP_TIMEOUT_MS: "5000",
  });
  const bridge = new ToolboxMcpBridge({ config, logger: silentLogger });
  cleanup.push(() => bridge.close());

  await assert.rejects(() => bridge.start(), /timed out/i);
  assert.match(await waitForFixtureFile(join(home, "list-entered")), /^\d+$/);
  assert.equal(bridge.ready, false);
});

test("MCP bridge close aborts and joins startup before any child can be spawned", async (t) => {
  const home = join(TEST_ROOT, "startup-close-fixed");
  const config = lifecycleConfig(home);
  let releaseMkdir;
  let markMkdirEntered;
  let mkdirSignal;
  let connectCalls = 0;
  const mkdirEntered = new Promise((resolve) => { markMkdirEntered = resolve; });
  const mkdirGate = new Promise((resolve) => { releaseMkdir = resolve; });
  t.mock.method(Client.prototype, "connect", () => {
    connectCalls += 1;
    return Promise.reject(new Error("Client.connect must not run after close"));
  });
  const bridge = new ToolboxMcpBridge({
    config,
    logger: silentLogger,
    io: {
      mkdir: (_path, options) => {
        mkdirSignal = options?.signal;
        markMkdirEntered();
        return mkdirGate;
      },
      readFile,
    },
  });
  cleanup.push(() => bridge.close());
  let startupSettled = false;
  const starting = bridge.start().then(
    () => { startupSettled = true; },
    () => { startupSettled = true; },
  );

  await mkdirEntered;
  let startupSettledWhenCloseSettled;
  const closing = bridge.close().then(() => {
    startupSettledWhenCloseSettled = startupSettled;
  });
  releaseMkdir();
  await closing;

  assert.equal(startupSettledWhenCloseSettled, true, "Close reported completion while startup was still running");
  await starting;
  assert.equal(mkdirSignal?.aborted, true, "Home creation did not receive the startup abort signal");
  assert.equal(connectCalls, 0, "Startup attempted an MCP connection after close completed");
  assert.equal(bridge.ready, false, "Startup became ready after close completed");
  assert.equal(bridge.transport, null, "Startup spawned a transport after close completed");
  assert.equal(bridge.pid, null);
});

test("MCP bridge close aborts and joins a late contract read", { timeout: 10_000 }, async (t) => {
  t.mock.method(Client.prototype, "connect", async () => ({}));
  t.mock.method(Client.prototype, "listTools", async () => ({ tools: [] }));
  t.mock.method(Client.prototype, "close", async () => {});
  const home = join(TEST_ROOT, "contract-close-fixed");
  const config = lifecycleConfig(home, {
    TOOLBOX_ROUTER_MCP_CONTRACT_PATH: join(home, "tool-contract.json"),
  });
  let markReadEntered;
  const readEntered = new Promise((resolve) => { markReadEntered = resolve; });
  let releaseRead;
  const readGate = new Promise((resolve) => { releaseRead = resolve; });
  let readSignal;
  const bridge = new ToolboxMcpBridge({
    config,
    logger: silentLogger,
    io: {
      mkdir: async () => {},
      readFile: (_path, options) => {
        readSignal = options?.signal;
        markReadEntered();
        return readGate;
      },
    },
  });
  cleanup.push(() => bridge.close());
  let startupSettled = false;
  const starting = bridge.start().then(
    () => { startupSettled = true; },
    () => { startupSettled = true; },
  );

  await readEntered;
  let startupSettledWhenCloseSettled;
  const closing = bridge.close();
  try {
    const outcome = await observeStartup(closing, 5_000);
    assert.equal(outcome.status, "fulfilled", "Close waited for the ignored contract read to settle");
    startupSettledWhenCloseSettled = startupSettled;
    assert.equal(readSignal?.aborted, true);
    assert.equal(startupSettledWhenCloseSettled, true, "Close reported completion while contract startup was still running");
    assert.equal(bridge.ready, false);
    assert.equal(bridge.transport, null);
    assert.equal(bridge.pid, null);
  } finally {
    releaseRead("{}");
    await starting;
  }
});

test("MCP bridge close aborts and joins an in-flight initialize connection", { timeout: 10_000 }, async (t) => {
  let markConnectEntered;
  const connectEntered = new Promise((resolve) => { markConnectEntered = resolve; });
  let releaseConnect;
  const connectGate = new Promise((resolve) => { releaseConnect = resolve; });
  let connectCalls = 0;
  t.mock.method(Client.prototype, "connect", () => {
    connectCalls += 1;
    markConnectEntered();
    return connectGate;
  });
  t.mock.method(Client.prototype, "close", async () => {});
  const home = join(TEST_ROOT, "connect-close-fixed");
  const bridge = new ToolboxMcpBridge({
    config: lifecycleConfig(home),
    logger: silentLogger,
    io: { mkdir: async () => {}, readFile },
  });
  cleanup.push(() => bridge.close());
  let startupSettled = false;
  const starting = bridge.start().then(
    () => { startupSettled = true; },
    () => { startupSettled = true; },
  );

  await connectEntered;
  let outcome;
  try {
    outcome = await observeStartup(bridge.close(), 2_000);
    assert.equal(outcome.status, "fulfilled", "Close did not abort the in-flight initialize request");
    assert.equal(startupSettled, true, "Close settled before startup joined the abort");
    assert.equal(connectCalls, 1);
    assert.equal(bridge.ready, false);
    assert.equal(bridge.transport, null);
    assert.equal(bridge.pid, null);
  } finally {
    releaseConnect({});
    await starting;
  }
});

test("MCP bridge close aborts and joins in-flight tool discovery", { timeout: 10_000 }, async (t) => {
  t.mock.method(Client.prototype, "connect", async () => ({}));
  t.mock.method(Client.prototype, "close", async () => {});
  const home = join(TEST_ROOT, "discovery-close-fixed");
  let markDiscoveryEntered;
  const discoveryEntered = new Promise((resolve) => { markDiscoveryEntered = resolve; });
  let releaseDiscovery;
  const discoveryGate = new Promise((resolve) => { releaseDiscovery = resolve; });
  let discoverySignal;
  t.mock.method(Client.prototype, "listTools", function (...args) {
    discoverySignal = args[1]?.signal;
    markDiscoveryEntered();
    return discoveryGate;
  });
  const bridge = new ToolboxMcpBridge({
    config: lifecycleConfig(home),
    logger: silentLogger,
    io: { mkdir: async () => {}, readFile },
  });
  cleanup.push(() => bridge.close());
  let startupSettled = false;
  const starting = bridge.start().then(
    () => { startupSettled = true; },
    () => { startupSettled = true; },
  );

  await discoveryEntered;
  let outcome;
  try {
    outcome = await observeStartup(bridge.close(), 2_000);
    assert.equal(outcome.status, "fulfilled", "Close waited for the ignored discovery request to settle");
    assert.equal(startupSettled, true, "Close settled before startup joined the abort");
    assert.equal(discoverySignal?.aborted, true);
    assert.equal(bridge.ready, false);
    assert.equal(bridge.transport, null);
    assert.equal(bridge.pid, null);
  } finally {
    releaseDiscovery({ tools: [] });
    await starting;
  }
});

test("MCP bridge can retry after a transient startup failure", async () => {
  await mkdir(TEST_ROOT, { recursive: true });
  const home = await mkdtemp(join(TEST_ROOT, "startup-retry-"));
  cleanup.push(home);
  let mkdirCalls = 0;
  const bridge = new ToolboxMcpBridge({
    config: lifecycleConfig(home),
    logger: silentLogger,
    io: {
      mkdir: async (...args) => {
        mkdirCalls += 1;
        if (mkdirCalls === 1) throw new Error("transient home creation failure");
        return mkdir(...args);
      },
      readFile,
    },
  });
  cleanup.push(() => bridge.close());

  await assert.rejects(() => bridge.start(), /transient home creation failure/);
  assert.equal(bridge.closing, null, "A settled startup failure latched the bridge closed");
  await bridge.ensureReady();

  assert.equal(mkdirCalls, 2);
  assert.equal(bridge.ready, true);
});

test("MCP bridge does not restart until a failed close confirms child exit", async () => {
  await mkdir(TEST_ROOT, { recursive: true });
  const home = await mkdtemp(join(TEST_ROOT, "failed-close-"));
  cleanup.push(home);
  let mkdirCalls = 0;
  let alive = true;
  const bridge = new ToolboxMcpBridge({
    config: lifecycleConfig(home, {
      TOOLBOX_ROUTER_MCP_COMMAND: "D:/Projects/toolbox/toolbox-router/missing-node.exe",
    }),
    logger: silentLogger,
    io: {
      mkdir: async (...args) => {
        mkdirCalls += 1;
        return mkdir(...args);
      },
      readFile,
    },
    processControl: {
      kill(pid, signal) {
        if (signal === 0 && !alive) {
          const error = new Error("process exited");
          error.code = "ESRCH";
          throw error;
        }
        return true;
      },
    },
    shutdownGraceMs: 10,
    killExitGraceMs: 10,
  });
  bridge.client = { close: async () => {} };
  bridge.pid = 424_242;
  bridge.closedPromise = new Promise(() => {});

  try {
    await assert.rejects(() => bridge.ensureReady(), /did not exit during shutdown/);
    assert.equal(mkdirCalls, 0, "Restart spawned a new generation after cleanup failed");
    assert.equal(bridge.pid, 424_242, "Failed close discarded the live child PID");
    assert.equal(bridge.closeRequested, true);
  } finally {
    alive = false;
    await bridge.close();
  }
});

test("MCP bridge uses one absolute deadline across startup phases", async (t) => {
  await mkdir(TEST_ROOT, { recursive: true });
  const home = await mkdtemp(join(TEST_ROOT, "absolute-deadline-"));
  cleanup.push(home);
  let now = 0;
  let discoveryTimeout;
  const originalConnect = Client.prototype.connect;
  const originalListTools = Client.prototype.listTools;
  t.mock.method(Client.prototype, "connect", function (...args) {
    now += 1_500;
    return originalConnect.apply(this, args);
  });
  t.mock.method(Client.prototype, "listTools", function (...args) {
    discoveryTimeout = args[1]?.timeout;
    now += 1_500;
    return originalListTools.apply(this, args);
  });
  const bridge = new ToolboxMcpBridge({
    config: lifecycleConfig(home, {
      TOOLBOX_ROUTER_MCP_CONTRACT_PATH: join(home, "tool-contract.json"),
    }),
    logger: silentLogger,
    clock: () => now,
    io: {
      mkdir: async (...args) => {
        now += 1_500;
        return mkdir(...args);
      },
      readFile: async () => {
        now += 1_500;
        return "{}";
      },
    },
  });
  cleanup.push(() => bridge.close());

  await assert.rejects(() => bridge.start(), /timed out/i);
  assert.equal(discoveryTimeout, 2_000, "Discovery received a fresh timeout instead of the absolute remaining budget");
  assert.equal(bridge.ready, false);
  assert.equal(bridge.transport, null);
  assert.equal(bridge.pid, null);
});

test("MCP bridge retains the PID when initialize returns an error", { timeout: 15_000 }, async () => {
  await mkdir(TEST_ROOT, { recursive: true });
  const home = await mkdtemp(join(TEST_ROOT, "initialize-error-"));
  cleanup.push(home);
  const entries = [];
  const bridge = new ToolboxMcpBridge({
    config: lifecycleConfig(home, {
      TOOLBOX_ROUTER_MCP_ARGS: JSON.stringify([INITIALIZE_ERROR_SERVER]),
    }),
    logger: { info: (line) => entries.push(line), error: (line) => entries.push(line) },
  });
  cleanup.push(() => bridge.close());

  await assert.rejects(() => bridge.start(), /initialize|Invalid params|closed/i);
  const childPid = Number(await waitForFixtureFile(join(home, "initialize-error.pid")));
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  assert.equal(bridge.ready, false);
  assert.equal(bridge.pid, null);
  assert.throws(() => process.kill(childPid, 0), (error) => error.code === "ESRCH");
  assert.match(entries.join("\n"), /"event":"mcp_stopped"/);
});

test("MCP bridge aborts stalled home creation at the absolute startup deadline", async () => {
  await mkdir(TEST_ROOT, { recursive: true });
  const home = await mkdtemp(join(TEST_ROOT, "startup-mkdir-"));
  cleanup.push(home);
  const config = lifecycleConfig(home);
  config.mcp.startupTimeoutMs = 50;
  let mkdirSignal;
  const bridge = new ToolboxMcpBridge({
    config,
    logger: silentLogger,
    io: {
      mkdir: (_path, options) => {
        mkdirSignal = options?.signal;
        if (!mkdirSignal) return new Promise(() => {});
        return new Promise((_, reject) => {
          mkdirSignal.addEventListener("abort", () => reject(mkdirSignal.reason), { once: true });
        });
      },
      readFile,
    },
  });
  cleanup.push(() => bridge.close());

  const outcome = await observeStartup(bridge.start(), 500);
  assert.equal(outcome.status, "rejected", "Startup remained pending after its deadline");
  assert.match(outcome.error.message, /timed out/i);
  assert.equal(mkdirSignal?.aborted, true);
  assert.equal(bridge.ready, false);
});

test("MCP bridge aborts contract reads and cleans up the discovered child", { timeout: 25_000 }, async () => {
  await mkdir(TEST_ROOT, { recursive: true });
  const home = await mkdtemp(join(TEST_ROOT, "startup-contract-"));
  cleanup.push(home);
  const config = lifecycleConfig(home, {
    TOOLBOX_ROUTER_MCP_CONTRACT_PATH: join(home, "tool-contract.json"),
  });
  let readSignal;
  let childPid;
  const bridge = new ToolboxMcpBridge({
    config,
    logger: silentLogger,
    io: {
      mkdir,
      readFile: (_path, options) => {
        readSignal = options?.signal;
        childPid = bridge.transport?.pid;
        if (!readSignal) return Promise.resolve("{}");
        return new Promise((_, reject) => {
          readSignal.addEventListener("abort", () => reject(readSignal.reason), { once: true });
        });
      },
    },
  });
  cleanup.push(() => bridge.close());

  const outcome = await observeStartup(bridge.start(), 20_000);
  assert.equal(outcome.status, "rejected", "A stalled contract read did not consume the startup deadline");
  assert.ok(readSignal, "The contract read did not receive the startup abort signal");
  assert.equal(readSignal.aborted, true);
  assert.match(outcome.error.message, /timed out/i);
  assert.equal(bridge.ready, false);
  assert.equal(typeof childPid, "number");
  assert.throws(() => process.kill(childPid, 0), (error) => error.code === "ESRCH");
});

test("MCP bridge retains and terminates a child when the initialize handshake fails", { timeout: 25_000 }, async () => {
  await mkdir(TEST_ROOT, { recursive: true });
  const home = await mkdtemp(join(TEST_ROOT, "startup-handshake-"));
  cleanup.push(home);
  const config = lifecycleConfig(home, {
    TOOLBOX_ROUTER_MCP_ARGS: JSON.stringify([STALLED_SERVER]),
    TOOLBOX_ROUTER_MCP_STARTUP_TIMEOUT_MS: "5000",
  });
  const bridge = new ToolboxMcpBridge({ config, logger: silentLogger });
  cleanup.push(() => bridge.close());
  let childPid;

  try {
    await assert.rejects(() => bridge.start(), /timed out/i);
    childPid = Number(await waitForFixtureFile(join(home, "stalled.pid")));
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    assert.equal(bridge.ready, false);
    assert.throws(() => process.kill(childPid, 0), (error) => error.code === "ESRCH");
  } finally {
    if (childPid) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // The regression may already have terminated it.
      }
    }
  }
});

test("MCP bridge waits for confirmed exit after sending SIGKILL", { timeout: 8_000 }, async () => {
  const entries = [];
  const config = lifecycleConfig("D:/Projects/toolbox/toolbox-router/test-mcp/unused");
  let resolveExited;
  const exited = new Promise((resolve) => { resolveExited = resolve; });
  const signals = [];
  const bridge = new ToolboxMcpBridge({
    config,
    logger: { info: (line) => entries.push(line), error: (line) => entries.push(line) },
    processControl: {
      kill(pid, signal) {
        signals.push(signal);
        if (signal === 0) return true;
        return true;
      },
    },
    shutdownGraceMs: 10,
    killExitGraceMs: 1_000,
  });
  bridge.client = { close: async () => {} };
  bridge.pid = 424_242;
  bridge.closedPromise = exited;
  let settled = false;
  const closing = bridge.close().then(
    () => { settled = "fulfilled"; },
    () => { settled = "rejected"; },
  );
  try {
    await delay(50);
    assert.ok(signals.includes("SIGKILL"), "Shutdown did not force-kill the child within its grace period");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "Shutdown finished before the killed child exited");
    resolveExited(true);
    await closing;
    assert.equal(settled, "fulfilled");
    assert.ok(signals.includes("SIGKILL"));
    assert.equal(bridge.status().pid, null);
    assert.match(entries.join("\n"), /mcp_stopped/);
  } finally {
    resolveExited(true);
    await closing;
  }
});

test("MCP bridge bounds a stalled client shutdown even without a live child", { timeout: 2500 }, async () => {
  const entries = [];
  const config = parseConfig({
    TOOLBOX_ROUTER_MODE: "bridge",
    TOOLBOX_ROUTER_UPSTREAM_BASE_URL: "http://localhost:7770/v1",
    TOOLBOX_ROUTER_UPSTREAM_API_KEY: "upstream-test-key",
    TOOLBOX_ROUTER_UPSTREAM_MODEL: "test-model",
  });
  const bridge = new ToolboxMcpBridge({
    config,
    logger: { info() {}, error: (line) => entries.push(line) },
  });
  bridge.client = { close: () => new Promise(() => {}) };
  bridge.pid = null;

  await bridge.close();

  assert.equal(bridge.client, null);
  assert.match(entries.join("\n"), /mcp_shutdown_error/);
});
