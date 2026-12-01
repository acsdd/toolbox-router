import { mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { auditToolContract } from "./contract-audit.mjs";
import { buildBridgeTools } from "./tool-policy.mjs";

function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createStartupDeadline(timeoutMs, clock = Date.now) {
  const controller = new AbortController();
  const deadline = clock() + timeoutMs;
  const timeoutError = () => new Error(`MCP startup timed out after ${timeoutMs}ms`);
  const timer = setTimeout(() => controller.abort(timeoutError()), timeoutMs);
  const check = () => {
    if (controller.signal.aborted) throw controller.signal.reason;
    if (clock() >= deadline) {
      const error = timeoutError();
      controller.abort(error);
      throw error;
    }
  };
  const wait = async (promise) => {
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(controller.signal.reason ?? timeoutError());
      controller.signal.addEventListener("abort", onAbort, { once: true });
      if (controller.signal.aborted) onAbort();
    });
    const raced = Promise.race([promise, aborted]);
    void raced.catch(() => {});
    try {
      check();
      return await raced;
    } finally {
      controller.signal.removeEventListener("abort", onAbort);
    }
  };
  return {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason ?? new Error("MCP startup was aborted")),
    remaining: () => Math.max(1, deadline - clock()),
    check,
    wait,
    clear: () => clearTimeout(timer),
  };
}

async function waitForExit(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function safeErrorType(error) {
  const value = error?.name;
  return typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value) ? value : "Error";
}

function isProcessAlive(pid, processControl = process) {
  if (!pid) return false;
  try {
    processControl.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function extractResultText(result) {
  if (result?.structuredContent !== undefined) {
    return JSON.stringify(result.structuredContent);
  }

  if (typeof result?.content === "string") return result.content;
  if (!Array.isArray(result?.content)) return JSON.stringify(result ?? {});

  return result.content
    .map((item) => {
      if (item?.type === "text" && typeof item.text === "string") return item.text;
      return `[${item?.type ?? "unknown"} content]`;
    })
    .join("\n");
}

export class ToolboxMcpBridge {
  constructor({
    config,
    logger = console,
    io = { mkdir, readFile },
    processControl = process,
    clock = Date.now,
    clientShutdownMs = 1000,
    shutdownGraceMs = 5000,
    killExitGraceMs = 1000,
  }) {
    this.config = config;
    this.logger = logger;
    this.io = io;
    this.processControl = processControl;
    this.clock = clock;
    this.clientShutdownMs = clientShutdownMs;
    this.shutdownGraceMs = shutdownGraceMs;
    this.killExitGraceMs = killExitGraceMs;
    this.ready = false;
    this.tools = [];
    this.contract = null;
    this.registry = new Map();
    this.client = null;
    this.transport = null;
    this.pid = null;
    this.starting = null;
    this.startupAbort = null;
    this.closing = null;
    this.closeRequested = false;
    this.closeEpoch = 0;
    this.generation = 0;
    this.activeGeneration = null;
    this.restarting = null;
    this.restartAttempts = 0;
    this.lastRestartAt = 0;
    this.stderrBytes = 0;
    this.closedPromise = new Promise((resolveClose) => {
      this.resolveClosed = resolveClose;
    });
  }

  status() {
    return {
      ready: this.ready,
      toolCount: this.tools.length,
      runtime: this.config.mcp.runtime,
      pid: this.pid,
      home: this.config.mcp.home,
      contract: this.contract,
    };
  }

  start() {
    if (this.ready) return Promise.resolve();
    if (this.starting) return this.starting;
    if (this.closing || this.closeRequested) {
      return Promise.reject(new Error("Toolbox MCP bridge is closing"));
    }

    const operation = Promise.resolve().then(() => this.startInternal());
    let tracked;
    tracked = operation.finally(() => {
      if (this.starting === tracked) this.starting = null;
    });
    this.starting = tracked;
    return tracked;
  }

  ensureReady() {
    if (this.ready) return Promise.resolve();
    if (this.starting) return this.starting;
    if (this.restarting) return this.restarting;
    if (this.closing || this.closeRequested) return Promise.reject(new Error("Toolbox MCP bridge is closing"));
    const cooldown = this.restartAttempts > 0 ? Math.min(30_000, 1000 * 2 ** (this.restartAttempts - 1)) : 0;
    if (Date.now() - this.lastRestartAt < cooldown) {
      return Promise.reject(new Error("Toolbox MCP restart is cooling down"));
    }
    this.restarting = this.restartInternal().finally(() => {
      this.restarting = null;
    });
    return this.restarting;
  }

  async restartInternal() {
    this.lastRestartAt = Date.now();
    this.restartAttempts += 1;
    this.logger.info(JSON.stringify({ event: "mcp_restart_attempt", attempt: this.restartAttempts }));
    try {
      const closing = this.close();
      const closeEpoch = this.closeEpoch;
      await closing;
      if (this.closeEpoch !== closeEpoch || this.closeRequested) {
        const error = new Error("Toolbox MCP bridge is closing");
        error.name = "AbortError";
        throw error;
      }
      this.stderrBytes = 0;
      await this.start();
      this.restartAttempts = 0;
    } catch (error) {
      this.ready = false;
      this.logger.error(JSON.stringify({ event: "mcp_restart_failed", error_type: safeErrorType(error) }));
      throw error;
    }
  }

  resolveContractPath() {
    if (this.config.mcp.contractPath) return this.config.mcp.contractPath;
    const entry = this.config.mcp.args.find((arg) => /[\\/]dist[\\/]index\.js$/i.test(arg));
    if (!entry) return "";
    return resolve(this.config.mcp.cwd || process.cwd(), dirname(entry), "tool-contract.json");
  }

  async loadContract(discoveredTools, signal) {
    const contractPath = this.resolveContractPath();
    if (!contractPath || /\.asar[\\/]/i.test(contractPath)) {
      return auditToolContract(undefined, discoveredTools);
    }

    let text;
    try {
      text = await this.io.readFile(contractPath, {
        encoding: "utf8",
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        return auditToolContract(undefined, discoveredTools);
      }
      throw new Error("Toolbox MCP contract could not be read");
    }

    let contract;
    try {
      contract = JSON.parse(text);
    } catch {
      contract = null;
    }
    return auditToolContract(contract, discoveredTools);
  }

  createGeneration() {
    this.generation += 1;
    let resolveClosed;
    const closedPromise = new Promise((resolve) => { resolveClosed = resolve; });
    return {
      id: this.generation,
      client: null,
      transport: null,
      pid: null,
      closedPromise,
      resolveClosed,
      closed: false,
      cleanupPromise: null,
      stderrBytes: 0,
    };
  }

  isCurrentGeneration(generation) {
    return this.activeGeneration === generation && !this.closeRequested;
  }

  assertCurrentGeneration(generation, startup) {
    startup.check();
    if (!this.isCurrentGeneration(generation)) {
      const error = new Error("Toolbox MCP bridge is closing");
      error.name = "AbortError";
      throw error;
    }
    if (generation.closed) throw new Error("Toolbox MCP child closed during startup");
  }

  handleTransportClose(generation) {
    generation.closed = true;
    generation.resolveClosed();
    if (this.activeGeneration !== generation) return;

    this.ready = false;
    this.pid = null;
    this.resolveClosed();
    if (!this.closeRequested) {
      this.logger.error(JSON.stringify({ event: "mcp_closed", runtime: this.config.mcp.runtime }));
    }
  }

  captureGeneration() {
    if (this.activeGeneration) return this.activeGeneration;
    if (!this.client && !this.transport && !this.pid) return null;
    return {
      id: 0,
      client: this.client,
      transport: this.transport,
      pid: this.pid,
      closedPromise: this.closedPromise,
      resolveClosed: this.resolveClosed,
      closed: false,
      cleanupPromise: null,
      stderrBytes: this.stderrBytes,
    };
  }

  cleanupGeneration(generation) {
    if (generation.cleanupPromise) return generation.cleanupPromise;
    const operation = this.cleanupGenerationInternal(generation);
    generation.cleanupPromise = operation;
    const clear = () => {
      if (generation.cleanupPromise === operation) generation.cleanupPromise = null;
    };
    operation.then(clear, clear);
    return operation;
  }

  async cleanupGenerationInternal(generation) {
    const current = this.activeGeneration === generation || (!this.activeGeneration && generation.id === 0);
    if (current) {
      this.ready = false;
      this.tools = [];
      this.registry = new Map();
    }
    const pid = generation.pid ?? generation.transport?.pid ?? null;

    try {
      if (generation.client) {
        await withTimeout(generation.client.close(), this.clientShutdownMs, "MCP client shutdown");
      }
    } catch (error) {
      this.logger.error(JSON.stringify({ event: "mcp_shutdown_error", error_type: safeErrorType(error) }));
    }

    let exited = pid
      ? await waitForExit(generation.closedPromise.then(() => true), this.shutdownGraceMs)
      : true;
    let killSent = false;
    if (!exited && isProcessAlive(pid, this.processControl)) {
      try {
        this.processControl.kill(pid, "SIGKILL");
        killSent = true;
      } catch {
        // The child may have exited between the liveness check and signal.
      }
    }

    if (killSent) {
      exited = await waitForExit(generation.closedPromise.then(() => true), this.killExitGraceMs);
    }

    if (!exited && isProcessAlive(pid, this.processControl)) {
      throw new Error(`Toolbox MCP child ${pid} did not exit during shutdown`);
    }

    generation.resolveClosed();
    if (current) {
      this.pid = null;
      this.client = null;
      this.transport = null;
      this.activeGeneration = null;
      this.resolveClosed();
    }
    this.logger.info(JSON.stringify({ event: "mcp_stopped", runtime: this.config.mcp.runtime, pid }));
  }

  async startInternal() {
    this.ready = false;
    this.tools = [];
    this.registry = new Map();
    this.contract = null;
    const generation = this.createGeneration();
    this.activeGeneration = generation;
    this.closedPromise = generation.closedPromise;
    this.resolveClosed = generation.resolveClosed;
    this.stderrBytes = 0;
    const startup = createStartupDeadline(this.config.mcp.startupTimeoutMs, this.clock);
    this.startupAbort = startup;

    try {
      this.assertCurrentGeneration(generation, startup);
      await startup.wait(this.io.mkdir(this.config.mcp.home, { recursive: true, signal: startup.signal }));
      this.assertCurrentGeneration(generation, startup);

      const env = {
        TOOLBOX_MCP_HOME: this.config.mcp.home,
        TOOLBOX_MCP_PORT: String(this.config.mcp.port),
      };
      if (["portable", "installed"].includes(this.config.mcp.runtime)) {
        env.ELECTRON_RUN_AS_NODE = "1";
      }

      const transport = new StdioClientTransport({
        command: this.config.mcp.command,
        args: this.config.mcp.args,
        cwd: this.config.mcp.cwd || undefined,
        env,
        stderr: "pipe",
      });
      generation.transport = transport;
      this.transport = transport;
      transport.onclose = () => this.handleTransportClose(generation);

      const client = new Client({ name: "toolbox-router", version: "0.1.0" }, { capabilities: {} });
      generation.client = client;
      this.client = client;
      client.onerror = (error) => {
        if (this.activeGeneration === generation) {
          this.logger.error(JSON.stringify({ event: "mcp_error", error_type: safeErrorType(error) }));
        }
      };

      transport.stderr?.on("data", (chunk) => {
        generation.stderrBytes += chunk.length;
        if (this.activeGeneration === generation) this.stderrBytes = generation.stderrBytes;
      });

      this.assertCurrentGeneration(generation, startup);
      let connecting;
      try {
        connecting = client.connect(transport);
      } finally {
        // StdioClientTransport spawns synchronously inside start(). Capture the
        // PID before a failed initialize response can clear the transport.
        generation.pid = transport.pid ?? null;
        if (this.isCurrentGeneration(generation)) this.pid = generation.pid;
      }
      await startup.wait(connecting);
      generation.pid = transport.pid ?? generation.pid;
      if (this.isCurrentGeneration(generation)) this.pid = generation.pid;
      this.assertCurrentGeneration(generation, startup);

      const listed = await startup.wait(client.listTools({}, {
        timeout: startup.remaining(),
        signal: startup.signal,
      }));
      this.assertCurrentGeneration(generation, startup);
      const discoveredTools = Array.isArray(listed.tools) ? listed.tools : [];
      const contract = await startup.wait(this.loadContract(discoveredTools, startup.signal));
      this.assertCurrentGeneration(generation, startup);
      this.contract = contract;
      if (contract.status !== "unavailable" && !contract.ok) {
        this.logger.error(
          JSON.stringify({
            event: "mcp_contract_audit",
            status: contract.status,
            policy_digest: contract.policyDigest,
            missing_from_policy: contract.missingFromPolicy.length,
            missing_from_discovery: contract.missingFromDiscovery.length,
          }),
        );
        throw new Error("Toolbox MCP contract does not match Router policy");
      }

      const tools = buildBridgeTools(discoveredTools);
      const allowedNames = new Set(tools.map((tool) => tool.function.name));
      const registry = new Map(
        discoveredTools
          .filter((tool) => allowedNames.has(tool.name))
          .map((tool) => [tool.name, tool]),
      );

      if (tools.length === 0) {
        throw new Error("No allowed Toolbox MCP tools were discovered");
      }

      this.assertCurrentGeneration(generation, startup);
      this.tools = tools;
      this.registry = registry;
      this.ready = true;
      this.logger.info(
        JSON.stringify({
          event: "mcp_ready",
          runtime: this.config.mcp.runtime,
          pid: generation.pid,
          tool_count: tools.length,
        }),
      );
    } catch (error) {
      this.ready = false;
      this.tools = [];
      this.registry = new Map();
      this.logger.error(
        JSON.stringify({
          event: "mcp_startup_failed",
          error_type: safeErrorType(error),
          stderr_bytes: generation.stderrBytes,
        }),
      );
      try {
        await this.cleanupGeneration(generation);
      } catch (cleanupError) {
        this.closeRequested = true;
        this.logger.error(
          JSON.stringify({
            event: "mcp_startup_cleanup_failed",
            error_type: safeErrorType(cleanupError),
          }),
        );
      }
      throw error;
    } finally {
      startup.clear();
      if (this.startupAbort === startup) this.startupAbort = null;
    }
  }

  async callTool(name, args = {}, { signal } = {}) {
    if (!this.ready || !this.registry.has(name)) {
      throw new Error(`Toolbox MCP tool is not available: ${name}`);
    }

    const startedAt = Date.now();
    try {
      const result = await withTimeout(
        this.client.callTool({ name, arguments: args }, undefined, {
          timeout: this.config.mcp.callTimeoutMs,
          ...(signal ? { signal } : {}),
        }),
        this.config.mcp.callTimeoutMs,
        `Toolbox MCP tool ${name}`,
      );
      const content = extractResultText(result);
      const bytes = Buffer.byteLength(content);
      const normalized =
        bytes > this.config.mcp.maxResultBytes
          ? {
              isError: true,
              content: `Tool result exceeded the ${this.config.mcp.maxResultBytes}-byte router limit and was not sent to the model.`,
              bytes,
            }
          : { isError: result?.isError === true, content, bytes };

      this.logger.info(
        JSON.stringify({
          event: "mcp_tool_call",
          name,
          duration_ms: Date.now() - startedAt,
          status: normalized.isError ? "error" : "ok",
          result_bytes: bytes,
        }),
      );
      return normalized;
    } catch (error) {
      this.logger.error(
        JSON.stringify({
          event: "mcp_tool_call",
          name,
          duration_ms: Date.now() - startedAt,
          status: "failed",
          error_type: safeErrorType(error),
        }),
      );
      throw error;
    }
  }

  close() {
    this.closeEpoch += 1;
    if (this.closing) return this.closing;
    this.closeRequested = true;
    const reason = new Error("Toolbox MCP bridge is closing");
    reason.name = "AbortError";
    this.startupAbort?.abort(reason);

    const operation = this.closeInternal();
    let tracked;
    tracked = operation.finally(() => {
      if (this.closing === tracked) this.closing = null;
    });
    this.closing = tracked;
    return tracked;
  }

  async closeInternal() {
    this.ready = false;
    this.tools = [];
    this.registry = new Map();
    const starting = this.starting;
    if (starting) await starting.catch(() => {});

    const generation = this.captureGeneration();
    if (generation) {
      await this.cleanupGeneration(generation);
    } else {
      this.pid = null;
      this.client = null;
      this.transport = null;
      this.resolveClosed();
      if (!starting) {
        this.logger.info(JSON.stringify({ event: "mcp_stopped", runtime: this.config.mcp.runtime, pid: null }));
      }
    }
    this.closeRequested = false;
  }
}
