# Toolbox Router

Toolbox Router is an early-stage local model gateway with an OpenAI-compatible HTTP interface. In bridge mode it connects to Toolbox MCP as a local stdio client, discovers an allowlisted tool surface, and forwards model conversations to a configured upstream. Restricted tools require approval; Gmail credential tools are blocked by the router's policy.

This checkout was imported from `E:\_2026-AI\Projects\quoder\toolbox-router`, including its Git history and existing uncommitted changes. Runtime and test data from `D:\Projects\ToolboxRouter` was verified and moved here. The original source checkout remains in place. Runtime directories and credentials are ignored by Git. The default data path is `D:\Projects\toolbox\toolbox-router`; an explicit `TOOLBOX_ROUTER_DATA_DIR` still overrides it.

When a client pins one function with an object-form `tool_choice`, the Router sends only that function upstream in the first model round. A small local model then has one schema to choose from instead of the whole merged catalogue, which is what makes the tool call happen at all on a 1.5B model. Later rounds relax the choice to `auto` and restore the merged list so the model can answer from the tool result. A pinned name the Router does not expose keeps the full catalogue.

## Development and verification

Node.js 22 or later is required to develop this source checkout. Install the locked dependencies with `npm ci`, then run:

```text
npm run check
npm test
npm run verify:mcp
```

The last command starts the sibling `../toolbox-mcp/dist/index.js` with a fresh, temporary MCP home, discovers tools and makes one read-only `system_stats` call. Build Toolbox MCP first if its `dist/index.js` is missing. The command does not connect to a model provider or print the returned system data.

## Qoder test setup

The `start-spike.cmd` launcher starts bridge mode on `127.0.0.1:18787`. Bridge mode requires a unique Router API key of at least 16 characters; the public preview key is no longer accepted. For an existing Qoder Router provider, run the portable **Setup Qoder.cmd** once before starting Router. It replaces only an insecure preview key, preserves a strong existing key, and saves a backup of Qoder settings. Restart Qoder if it has not reloaded its settings. The launcher reads that provider's Router key without displaying it. For other clients, set `TOOLBOX_ROUTER_API_KEY` and configure the same key in the client. Use the OpenAI-compatible Chat Completions base URL `http://127.0.0.1:18787/v1` and model `toolbox-spike`.

The Router key is separate from the upstream provider key. The upstream defaults to the JMB local gateway at `http://127.0.0.1:8100/v1`, which accepts loopback requests without a credential, so bridge mode needs no upstream key there. Point `TOOLBOX_ROUTER_UPSTREAM_BASE_URL` at a non-loopback gateway and a key becomes required — set `TOOLBOX_ROUTER_UPSTREAM_API_KEY`, or keep it in the existing Qoder `local-chat` provider. The launcher does not print either key or send model requests on startup. Pass `--smoke` only when you explicitly want live model checks.

The Router waits for the Toolbox MCP tool surface before it starts listening, and Toolbox MCP needs about 20 seconds to finish its service initialization on this machine. That exceeds the 15-second default of `TOOLBOX_ROUTER_MCP_STARTUP_TIMEOUT_MS`, so raise it when starting the Router (`set TOOLBOX_ROUTER_MCP_STARTUP_TIMEOUT_MS=120000`). With the default the Router still binds its port but reports `ok:false` and no tools in `/health`, and the launcher stops with "Router did not become healthy".

Router's `toolbox-spike` alias defaults to the upstream model `gemini-3.8-flash-low`, intended for a connected Gemini subscription. The chosen JMB gateway must have access to that model. Whether JMB's OpenAI-compatible surface returns Gemini thought signatures has not been verified, so a Gemini request that executes a Router tool may still fail during the subsequent model round; this integration remains a release blocker until confirmed. To use a different connected model, set `TOOLBOX_ROUTER_UPSTREAM_MODEL` when starting Router. For example, in PowerShell, set `$env:TOOLBOX_ROUTER_UPSTREAM_MODEL = 'your-available-model'` and then run `& '.\Start Router.cmd'` from the portable folder. This changes only that launch; it does not modify JMB settings. Check the provider's own status if it reports an account or capacity error.

The default listener is local-only. A non-loopback `TOOLBOX_ROUTER_HOST` requires an explicit Router key of at least 16 characters. This candidate uses plain HTTP; use a trusted connection for any LAN exposure. Toolbox Desktop's **Toolbox connections** tool checks the default local ports and Router/MCP readiness without accessing the upstream gateway's private data.

`scripts/build-portable.ps1` builds a new candidate folder containing Node, Router, Toolbox MCP and their dependencies; its **Start Router.cmd** uses the included runtime. Router data can be stored on any local Windows drive. Model storage and capacity checks still use the existing D: drive convention, and bridge mode needs a configured upstream. `node scripts/verify-portable.mjs --bundle dist/portable-candidate` checks a candidate with a synthetic credential, without making an upstream model request. Existing output folders are never overwritten by the packaging script.

For an explicit live check, `node scripts/verify-portable.mjs --live` uses the configured upstream provider credential and sends a synthetic prompt plus the isolated MCP profile's `crypto_status` result to the configured model provider. It starts a temporary Router on a separate local port and shuts it down afterward. The Qoder IDE and Qoder CLI can have separate login state; a CLI login failure does not establish whether the IDE can use its configured provider.

## Integration and release work

- The bridge uses MCP stdio directly; Marketplace remote endpoints retain their existing public-HTTPS policy. No remote-policy exception is needed for this local connection.
- Review LAN transport and credentials separately before network exposure; the built-in listener uses HTTP rather than TLS.
- Exercise the full client → Router → model provider → Toolbox MCP tool → client flow with a user-selected provider, including streaming, cancellation, failed upstream requests, and approval-required tools.
- Reconcile model aliases and tool policy with the current Toolbox MCP catalog; document which tools are available and how approvals are handled.
- Package the runtime and dependencies for end users, with configuration, data migration, startup/shutdown, and upgrade tests. The source checkout's Node.js and `npm ci` requirements are not a finished portable distribution.
- Test the packaged Router and Toolbox MCP together without relying on a separately installed Node.js runtime or development checkout.
