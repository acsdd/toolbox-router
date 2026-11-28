import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { test } from "node:test";

import { parseConfig } from "../src/config.mjs";
import { prepareMcpRuntime, resolvePortableExecutable, stopLaunchedProcess } from "../scripts/launch-spike.mjs";
import {
  compareSemver,
  createPortableArtifactReceipt,
  parsePortableArtifactName,
  parseSemver,
  parseSha256Sums,
  RECEIPT_FORMAT,
  RECEIPT_FORMAT_VERSION,
  receiptDisagreements,
  selectLatestPortableArtifact,
  SHA256SUMS_FILENAME,
  verifyPortableArtifact,
} from "../scripts/portable-artifact.mjs";

const SOURCE_ROOT = "D:/Projects/Toolbox/toolbox-mcp";
const DIST = `${SOURCE_ROOT}/dist`;
const DIST_DISCOVERY = `${DIST}/ModelFarm-data/settings/control/discovery.json`;
const APPDATA = "D:/Roaming";
const APPDATA_DISCOVERY = `${APPDATA}/Model Farm/control/discovery.json`;
const TOKEN = "never-copy-this-value";
const INSTALLATION_ID = "11111111-2222-3333-4444-555555555555";
const PANEL_ORIGIN = "http://127.0.0.1:3851";
const SECRET_MARKERS = [TOKEN, INSTALLATION_ID, PANEL_ORIGIN, "controlToken", "panelOrigin", '"mcp"'];

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function discoveryRecord(overrides = {}) {
  return {
    schemaVersion: 1,
    installationId: INSTALLATION_ID,
    executablePath: "D:/Programs/Model Farm Portable/Model Farm.exe",
    installKind: "portable",
    appVersion: "0.9.27",
    apiVersions: [1],
    capabilities: ["toolbox-control"],
    panelOrigin: PANEL_ORIGIN,
    mcp: { command: "Model Farm.exe", args: [] },
    controlToken: TOKEN,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  };
}

function receiptFor(name, content, overrides = {}) {
  const parsed = parsePortableArtifactName(name);
  return {
    format: RECEIPT_FORMAT,
    formatVersion: RECEIPT_FORMAT_VERSION,
    artifactName: name,
    ...(parsed ? { appVersion: parsed.version } : {}),
    bytes: Buffer.byteLength(content),
    sha256: sha256(content),
    ...overrides,
  };
}

// Adds ModelFarm-Portable-<version>.exe files plus optional evidence to a file map.
function withArtifacts(files, versions, { sums = true } = {}) {
  const result = { ...files };
  const sumsLines = [];
  for (const version of versions) {
    const name = `ModelFarm-Portable-${version}.exe`;
    const content = `artifact-bytes-${version}`;
    result[`${DIST}/${name}`] = { content };
    if (sums) sumsLines.push(`${sha256(content)}  ${name}`);
  }
  if (sums) result[`${DIST}/SHA256SUMS.txt`] = { content: `${sumsLines.join("\n")}\n` };
  return result;
}

function enoent(path) {
  return Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
}

function createFakeFileSystem(files) {
  const keys = [...Object.keys(files)].map((path) => [path.replaceAll("\\", "/").replace(/\/+$/, ""), path]);
  const entryFor = (path) => files[keys.find(([key]) => key === path.replaceAll("\\", "/").replace(/\/+$/, ""))?.[1]];
  return {
    async statImpl(path) {
      const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "");
      const entry = entryFor(path);
      if (entry) {
        return {
          size: Buffer.byteLength(entry.content ?? ""),
          isFile: () => !entry.directory,
          isDirectory: () => Boolean(entry.directory),
        };
      }
      // Implicit directories that only contain files.
      if (keys.some(([key]) => key.startsWith(`${normalized}/`))) {
        return { size: 0, isFile: () => false, isDirectory: () => true };
      }
      throw enoent(path);
    },
    async readFile(path) {
      const entry = entryFor(path);
      if (!entry) throw enoent(path);
      if (entry.directory) throw Object.assign(new Error(`EISDIR: ${path}`), { code: "EISDIR" });
      return Buffer.from(entry.content);
    },
    async readdirImpl(directory) {
      const prefix = `${directory.replaceAll("\\", "/").replace(/\/+$/, "")}/`;
      if (!keys.some(([key]) => key.startsWith(prefix))) throw enoent(directory);
      return keys
        .filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes("/"))
        .map(([key]) => {
          const name = basename(key);
          const directory_ = Boolean(files[key]?.directory);
          return { name, isFile: () => !directory_, isDirectory: () => directory_ };
        });
    },
    async hashFile(path) {
      const entry = entryFor(path);
      if (!entry) throw enoent(path);
      return sha256(entry.content);
    },
  };
}

function resolverFor(files, env = {}, options = {}) {
  const fs = createFakeFileSystem(files);
  const calls = { hashed: [], read: [] };
  return {
    calls,
    resolve: (extra = {}) =>
      resolvePortableExecutable({
        ...fs,
        hashFile: async (path) => {
          calls.hashed.push(path);
          return fs.hashFile(path);
        },
        readFile: async (path) => {
          calls.read.push(path);
          return fs.readFile(path);
        },
        env: { APPDATA, ...env },
        ...options,
        ...extra,
      }),
  };
}

function assertSecretFree(value) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  for (const marker of SECRET_MARKERS) {
    assert.equal(serialized.includes(marker), false, `secret-bearing marker leaked: ${marker}\n${serialized}`);
  }
}

async function assertRejects(promise, { code, includes = [] }) {
  let error;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, "expected the resolution to fail");
  if (code) assert.equal(error.code, code, error.message);
  for (const fragment of includes) assert.ok(error.message.includes(fragment), `${error.message} should include ${fragment}`);
  assertSecretFree({ message: error.message, code: error.code, ...error });
  return error;
}

test("semantic version ordering follows semver precedence rules", () => {
  const ascending = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
    "1.0.1",
    "1.9.9",
    "1.10.0-rc.1",
    "1.10.0",
    "1.10.1",
    "2.0.0",
  ];
  for (let index = 1; index < ascending.length; index += 1) {
    assert.ok(compareSemver(ascending[index - 1], ascending[index]) < 0, `${ascending[index - 1]} < ${ascending[index]}`);
    assert.ok(compareSemver(ascending[index], ascending[index - 1]) > 0, `${ascending[index]} > ${ascending[index - 1]}`);
  }
  assert.equal(compareSemver("1.2.3", "1.2.3"), 0);
  assert.equal(compareSemver("1.2.3+build.5", "1.2.3"), 0);
  for (const invalid of ["1.2", "1.2.3.4", "v1.2.3", "01.2.3", "1.2.3-", "1.2.3-01", "1.2.3-rc.01", "", "latest"]) {
    assert.equal(parseSemver(invalid), undefined, `${invalid} should be rejected`);
  }
  assert.equal(parsePortableArtifactName("ModelFarm-Portable-1.2.3-rc.1.exe").version, "1.2.3-rc.1");
  assert.equal(parsePortableArtifactName("SHA256SUMS.txt"), undefined);
  assert.equal(parsePortableArtifactName("ModelFarm-Portable-1.2.3.exe.sha256"), undefined);
  assert.equal(parsePortableArtifactName("ModelFarm-Portable-1.2.3.exe.receipt.json"), undefined);
  assert.equal(parsePortableArtifactName("ModelFarm-Portable-latest.exe").malformed, true);
});

test("artifact selection is deterministic regardless of enumeration order and ignores non-artifacts", () => {
  const names = [
    "ModelFarm-Portable-1.10.0-rc.1.exe",
    "ModelFarm-Portable-1.9.9.exe",
    "ModelFarm-Portable-1.10.0.exe",
    "ModelFarm-Portable-1.2.3.exe.sha256",
    "ModelFarm-Portable-1.2.3.exe.receipt.json",
    "SHA256SUMS.txt",
    "tool-contract.json",
    "ModelFarm-Portable-0.9.27.exe",
  ];
  for (const ordering of [names, [...names].reverse(), [...names].sort()]) {
    assert.deepEqual(selectLatestPortableArtifact(ordering, { directory: DIST }), { name: "ModelFarm-Portable-1.10.0.exe", version: "1.10.0" });
  }
  assert.deepEqual(selectLatestPortableArtifact(["ModelFarm-Portable-1.10.0.exe", "ModelFarm-Portable-1.10.0-rc.1.exe"]), {
    name: "ModelFarm-Portable-1.10.0.exe",
    version: "1.10.0",
  });
  assert.deepEqual(selectLatestPortableArtifact(["ModelFarm-Portable-1.10.0.exe", "ModelFarm-Portable-1.10.1-rc.1.exe"]), {
    name: "ModelFarm-Portable-1.10.1-rc.1.exe",
    version: "1.10.1-rc.1",
  });
});

test("artifact selection fails clearly for missing, ambiguous, and malformed candidates", () => {
  assert.throws(() => selectLatestPortableArtifact([], { directory: DIST }), (error) => {
    assert.equal(error.code, "PORTABLE_ARTIFACT_MISSING");
    assert.ok(error.message.includes(DIST));
    return true;
  });
  assert.throws(() => selectLatestPortableArtifact(["SHA256SUMS.txt", "ModelFarm-Portable-1.2.3.exe.sha256"]), /PORTABLE_ARTIFACT_MISSING|found in/);
  assert.throws(
    () => selectLatestPortableArtifact(["ModelFarm-Portable-1.2.3.exe", "ModelFarm-Portable-1.2.3.EXE"]),
    (error) => {
      assert.equal(error.code, "PORTABLE_ARTIFACT_AMBIGUOUS");
      assert.ok(error.message.includes("ModelFarm-Portable-1.2.3.exe"));
      assert.ok(error.message.includes("ModelFarm-Portable-1.2.3.EXE"));
      return true;
    },
  );
  assert.throws(
    () => selectLatestPortableArtifact(["ModelFarm-Portable-1.2.3+build.1.exe", "ModelFarm-Portable-1.2.3+build.2.exe"]),
    (error) => {
      assert.equal(error.code, "PORTABLE_ARTIFACT_AMBIGUOUS");
      return true;
    },
  );
  assert.throws(
    () => selectLatestPortableArtifact(["ModelFarm-Portable-1.2.3.exe", "ModelFarm-Portable-1.3.exe"]),
    (error) => {
      assert.equal(error.code, "PORTABLE_ARTIFACT_MALFORMED");
      assert.ok(error.message.includes("ModelFarm-Portable-1.3.exe"));
      return true;
    },
  );
  assert.throws(() => selectLatestPortableArtifact(["ModelFarm-Portable-latest.exe"]), /PORTABLE_ARTIFACT_MALFORMED|Malformed/);
});

test("SHA256SUMS parsing accepts standard lines and rejects malformed ones", () => {
  const digest = "a".repeat(64);
  const entries = parseSha256Sums(`# comment\r\n\r\n${digest}  ModelFarm-Portable-1.2.3.exe\r\n${"B".repeat(64)} *./ModelFarm-Portable-1.2.4.exe\r\n`);
  assert.equal(entries.get("ModelFarm-Portable-1.2.3.exe"), digest);
  assert.equal(entries.get("ModelFarm-Portable-1.2.4.exe"), "b".repeat(64));
  assert.throws(() => parseSha256Sums(`${digest} ModelFarm-Portable-1.2.3.exe`), /Malformed SHA256SUMS.txt line 1/);
  assert.throws(() => parseSha256Sums(`not-a-digest  file.exe`), (error) => {
    assert.equal(error.code, "PORTABLE_ARTIFACT_EVIDENCE_MALFORMED");
    assert.equal(error.message.includes("not-a-digest"), false);
    return true;
  });
});

test("explicit option wins over environment, discovery, and directory artifacts", async () => {
  const files = withArtifacts(
    {
      [DIST_DISCOVERY]: { content: JSON.stringify(discoveryRecord({ executablePath: "D:/Discovery/Model Farm.exe" })) },
      "D:/Discovery/Model Farm.exe": { content: "discovery-bytes" },
      "D:/Explicit/ModelFarm-Portable-1.0.0.exe": { content: "explicit-bytes" },
    },
    ["1.10.0"],
  );
  const { resolve, calls } = resolverFor(files, { TOOLBOX_ROUTER_MCP_PORTABLE_EXE: "D:/Env/ModelFarm-Portable-1.5.0.exe" });
  const result = await resolve({ portableExe: "D:\\Explicit\\ModelFarm-Portable-1.0.0.exe" });

  assert.equal(result.portableExe, "D:/Explicit/ModelFarm-Portable-1.0.0.exe");
  assert.equal(result.source, "option");
  assert.equal(result.appVersion, "1.0.0");
  assert.deepEqual(result.verification, { required: false, evidence: [], verified: false });
  assert.deepEqual(calls.hashed, []);
  assert.equal(calls.read.includes(DIST_DISCOVERY), false);
  assert.deepEqual(Object.keys(result).sort(), ["appVersion", "portableExe", "source", "verification"]);
});

test("explicit environment path resolves without discovery or artifacts and never falls back", async () => {
  const files = withArtifacts({ "D:/Env/ModelFarm-Portable-1.5.0.exe": { content: "env-bytes" } }, ["1.10.0"]);
  const fromEnvironment = await resolverFor(files, { TOOLBOX_ROUTER_MCP_PORTABLE_EXE: " D:/Env/ModelFarm-Portable-1.5.0.exe " }).resolve();
  assert.equal(fromEnvironment.portableExe, "D:/Env/ModelFarm-Portable-1.5.0.exe");
  assert.equal(fromEnvironment.source, "environment");

  const missing = await assertRejects(resolverFor(files, { TOOLBOX_ROUTER_MCP_PORTABLE_EXE: "D:/Env/missing.exe" }).resolve(), {
    includes: ["Portable Model Farm artifact not found: D:/Env/missing.exe"],
  });
  assert.equal(missing.code, undefined);
  assert.equal(missing.message.includes("1.10.0"), false);

  const directory = await assertRejects(resolverFor(files, { TOOLBOX_ROUTER_MCP_PORTABLE_EXE: DIST }).resolve(), {
    code: "PORTABLE_ARTIFACT_UNREADABLE",
    includes: ["not a regular file"],
  });
  assert.equal(directory.message.includes("1.10.0"), false);
});

test("explicit and discovery paths validate any checksum or receipt evidence that is present", async () => {
  const name = "ModelFarm-Portable-1.2.3.exe";
  const files = withArtifacts(
    { [`${DIST}/${name}.sha256`]: { content: `${sha256("artifact-bytes-1.2.3")}  ${name}\n` } },
    ["1.2.3"],
    { sums: false },
  );
  const verified = await resolverFor(files, { TOOLBOX_ROUTER_MCP_PORTABLE_EXE: `${DIST}/${name}` }).resolve();
  assert.equal(verified.verification.verified, true);
  assert.deepEqual(verified.verification.evidence, [`${name}.sha256`]);
  assert.equal(verified.verification.sha256, sha256("artifact-bytes-1.2.3"));

  await assertRejects(
    resolverFor(
      withArtifacts({ [`${DIST}/${name}.sha256`]: { content: "c".repeat(64) } }, ["1.2.3"], { sums: false }),
      { TOOLBOX_ROUTER_MCP_PORTABLE_EXE: `${DIST}/${name}` },
    ).resolve(),
    { code: "PORTABLE_ARTIFACT_CHECKSUM_MISMATCH", includes: [`${name}.sha256`] },
  );

  await assertRejects(
    resolverFor(withArtifacts({}, ["1.2.3"]), { TOOLBOX_ROUTER_MCP_PORTABLE_EXE: `${DIST}/${name}`, TOOLBOX_ROUTER_MCP_PORTABLE_DIR: DIST }).resolve({
      hashFile: async () => "d".repeat(64),
    }),
    { code: "PORTABLE_ARTIFACT_CHECKSUM_MISMATCH", includes: [name, SHA256SUMS_FILENAME] },
  );

  // A sums file that does not mention an explicitly selected file is not evidence about it.
  const unlistedFiles = withArtifacts({}, ["1.10.0"]);
  unlistedFiles[`${DIST}/${name}`] = { content: "artifact-bytes-1.2.3" };
  const unlisted = await resolverFor(unlistedFiles, { TOOLBOX_ROUTER_MCP_PORTABLE_EXE: `${DIST}/${name}` }).resolve();
  assert.equal(unlisted.portableExe, `${DIST}/${name}`);
  assert.deepEqual(unlisted.verification, { required: false, evidence: [], verified: false });

  const discoveryFiles = {
    [DIST_DISCOVERY]: { content: JSON.stringify(discoveryRecord()) },
    "D:/Programs/Model Farm Portable/Model Farm.exe": { content: "portable-bytes" },
    "D:/Programs/Model Farm Portable/Model Farm.exe.receipt.json": {
      content: JSON.stringify(receiptFor("Model Farm.exe", "portable-bytes", { appVersion: "0.9.27" })),
    },
  };
  const discovered = await resolverFor(discoveryFiles).resolve();
  assert.equal(discovered.verification.verified, true);
  assert.equal(discovered.verification.appVersion, "0.9.27");

  const staleReceipt = {
    ...discoveryFiles,
    "D:/Programs/Model Farm Portable/Model Farm.exe.receipt.json": {
      content: JSON.stringify(receiptFor("Model Farm.exe", "other-bytes", { appVersion: "0.9.27" })),
    },
  };
  await assertRejects(resolverFor(staleReceipt).resolve(), { code: "PORTABLE_ARTIFACT_RECEIPT_MISMATCH", includes: ["bytes", "sha256"] });
});

test("compatible portable discovery is selected and the result is secret-free", async () => {
  const files = withArtifacts(
    {
      // An installed record beside a compatible portable record is simply not a candidate.
      [APPDATA_DISCOVERY]: { content: JSON.stringify(discoveryRecord({ installKind: "installed", executablePath: "D:/Programs/Model Farm/Model Farm.exe" })) },
      [DIST_DISCOVERY]: {
        content: `\uFEFF${JSON.stringify(discoveryRecord({ extraField: { nested: TOKEN }, executablePath: "D:\\Programs\\Model Farm Portable\\Model Farm.exe" }))}`,
      },
      "D:/Programs/Model Farm Portable/Model Farm.exe": { content: "portable-bytes" },
    },
    ["1.10.0"],
  );
  const result = await resolverFor(files).resolve();

  assert.equal(result.source, "discovery");
  assert.equal(result.portableExe, "D:/Programs/Model Farm Portable/Model Farm.exe");
  assert.equal(result.discoveryPath, DIST_DISCOVERY);
  assert.equal(result.appVersion, "0.9.27");
  assert.deepEqual(Object.keys(result).sort(), ["appVersion", "discoveryPath", "portableExe", "source", "verification"]);
  assertSecretFree(result);
  assert.deepEqual(result.verification, { required: false, evidence: [], verified: false });
});

test("TOOLBOX_ROUTER_MCP_DISCOVERY_PATH names one discovery file and is authoritative", async () => {
  const custom = "D:/Control/custom-discovery.json";
  const files = withArtifacts(
    {
      [custom]: { content: JSON.stringify(discoveryRecord()) },
      [APPDATA_DISCOVERY]: { content: "{not json" },
      "D:/Programs/Model Farm Portable/Model Farm.exe": { content: "portable-bytes" },
    },
    ["1.10.0"],
  );
  const result = await resolverFor(files, { TOOLBOX_ROUTER_MCP_DISCOVERY_PATH: custom }).resolve();
  assert.equal(result.source, "discovery");
  assert.equal(result.discoveryPath, custom);

  await assertRejects(resolverFor(files, { TOOLBOX_ROUTER_MCP_DISCOVERY_PATH: "D:/Control/missing.json" }).resolve(), {
    code: "DISCOVERY_MISSING",
    includes: ["Discovery file not found: D:/Control/missing.json"],
  });
});

test("malformed, incompatible, and installed-only discovery sets fail clearly without token leakage", async () => {
  const portableExe = { "D:/Programs/Model Farm Portable/Model Farm.exe": { content: "portable-bytes" } };

  await assertRejects(
    resolverFor(withArtifacts({ [DIST_DISCOVERY]: { content: `{"controlToken":"${TOKEN}"` }, ...portableExe }, ["1.10.0"])).resolve(),
    { code: "DISCOVERY_MALFORMED", includes: ["not valid JSON", DIST_DISCOVERY] },
  );
  await assertRejects(
    resolverFor(withArtifacts({ [DIST_DISCOVERY]: { content: JSON.stringify([discoveryRecord()]) }, ...portableExe }, ["1.10.0"])).resolve(),
    { code: "DISCOVERY_INCOMPATIBLE", includes: ["not a JSON object", "TOOLBOX_ROUTER_MCP_PORTABLE_EXE"] },
  );

  const incompatible = [
    [{ schemaVersion: 2 }, "schemaVersion is not 1"],
    [{ installKind: "installed" }, "installKind is not portable"],
    [{ apiVersions: [2] }, "apiVersions does not include 1"],
    [{ apiVersions: ["1"] }, "apiVersions does not include 1"],
    [{ capabilities: ["panel"] }, "capabilities does not include toolbox-control"],
    [{ capabilities: "toolbox-control" }, "capabilities does not include toolbox-control"],
    [{ executablePath: "D:/Missing/Model Farm.exe" }, "executablePath is not an existing regular file: D:/Missing/Model Farm.exe"],
    [{ executablePath: "" }, "executablePath is missing"],
  ];
  for (const [overrides, reason] of incompatible) {
    const files = withArtifacts({ [DIST_DISCOVERY]: { content: JSON.stringify(discoveryRecord(overrides)) }, ...portableExe }, ["1.10.0"]);
    await assertRejects(resolverFor(files).resolve(), { code: "DISCOVERY_INCOMPATIBLE", includes: ["No compatible portable", DIST_DISCOVERY, reason] });
  }

  // Installed-only discovery never falls back to directory artifacts.
  const installedOnly = withArtifacts(
    { [APPDATA_DISCOVERY]: { content: JSON.stringify(discoveryRecord({ installKind: "installed", executablePath: "D:/Programs/Model Farm/Model Farm.exe" })) } },
    ["1.10.0"],
  );
  const harness = resolverFor(installedOnly);
  const error = await assertRejects(harness.resolve(), {
    code: "DISCOVERY_INCOMPATIBLE",
    includes: [APPDATA_DISCOVERY, "installKind is not portable"],
  });
  assert.equal(error.message.includes("1.10.0"), false);
  assert.equal(harness.calls.hashed.length, 0);

  await assertRejects(
    resolverFor(
      withArtifacts(
        {
          [DIST_DISCOVERY]: { content: JSON.stringify(discoveryRecord()) },
          [APPDATA_DISCOVERY]: { content: JSON.stringify(discoveryRecord({ executablePath: "D:/Other Portable/Model Farm.exe" })) },
          ...portableExe,
          "D:/Other Portable/Model Farm.exe": { content: "other-bytes" },
        },
        ["1.10.0"],
      ),
    ).resolve(),
    { code: "DISCOVERY_AMBIGUOUS", includes: ["D:/Programs/Model Farm Portable/Model Farm.exe", "D:/Other Portable/Model Farm.exe"] },
  );
});

test("absent discovery permits artifact fallback with deterministic latest selection", async () => {
  const files = withArtifacts({}, ["0.9.9", "1.9.9", "1.10.0-rc.1", "1.10.0", "1.2.3"]);
  const { resolve, calls } = resolverFor(files);
  const result = await resolve();

  assert.equal(result.source, "artifact");
  assert.equal(result.portableExe, `${DIST}/ModelFarm-Portable-1.10.0.exe`);
  assert.equal(result.appVersion, "1.10.0");
  assert.equal(result.verification.required, true);
  assert.equal(result.verification.verified, true);
  assert.deepEqual(result.verification.evidence, ["SHA256SUMS.txt"]);
  assert.equal(result.verification.sha256, sha256("artifact-bytes-1.10.0"));
  assert.equal(result.verification.bytes, Buffer.byteLength("artifact-bytes-1.10.0"));
  assert.deepEqual(calls.hashed, [`${DIST}/ModelFarm-Portable-1.10.0.exe`]);

  const releaseOnly = withArtifacts({}, ["1.10.0-rc.1", "1.10.1-rc.2", "1.9.9"]);
  assert.equal((await resolverFor(releaseOnly).resolve()).portableExe, `${DIST}/ModelFarm-Portable-1.10.1-rc.2.exe`);
});

test("TOOLBOX_ROUTER_MCP_PORTABLE_DIR overrides the default source output directory", async () => {
  const custom = "D:/Releases/candidate";
  const files = {
    ...withArtifacts({}, ["1.10.0"]),
    [`${custom}/ModelFarm-Portable-1.11.0.exe`]: { content: "candidate-bytes" },
    [`${custom}/ModelFarm-Portable-1.11.0.exe.receipt.json`]: {
      content: JSON.stringify(receiptFor("ModelFarm-Portable-1.11.0.exe", "candidate-bytes")),
    },
  };
  const overridden = await resolverFor(files, { TOOLBOX_ROUTER_MCP_PORTABLE_DIR: custom }).resolve();
  assert.equal(overridden.portableExe, `${custom}/ModelFarm-Portable-1.11.0.exe`);
  assert.deepEqual(overridden.verification.evidence, ["ModelFarm-Portable-1.11.0.exe.receipt.json"]);
  assert.equal(overridden.verification.appVersion, "1.11.0");

  const defaultResult = await resolverFor(files).resolve();
  assert.equal(defaultResult.portableExe, `${DIST}/ModelFarm-Portable-1.10.0.exe`);

  // TOOLBOX_ROUTER_MCP_SOURCE_ROOT moves the default <source>/dist artifact directory.
  const otherSource = "D:/Elsewhere/toolbox-mcp";
  const fromSourceRoot = await resolverFor({
    ...files,
    [`${otherSource}/dist/ModelFarm-Portable-1.0.0.exe`]: { content: "elsewhere-bytes" },
    [`${otherSource}/dist/ModelFarm-Portable-1.0.0.exe.receipt.json`]: {
      content: JSON.stringify(receiptFor("ModelFarm-Portable-1.0.0.exe", "elsewhere-bytes")),
    },
  }, { TOOLBOX_ROUTER_MCP_SOURCE_ROOT: otherSource }).resolve();
  assert.equal(fromSourceRoot.portableExe, `${otherSource}/dist/ModelFarm-Portable-1.0.0.exe`);
  await assertRejects(resolverFor(files, { TOOLBOX_ROUTER_MCP_SOURCE_ROOT: "D:/Empty" }).resolve(), {
    code: "PORTABLE_ARTIFACT_MISSING",
    includes: ["D:/Empty/dist"],
  });
});

test("missing artifacts, same-version ambiguity, and malformed newest candidates fail without fallback", async () => {
  await assertRejects(resolverFor({}).resolve(), {
    code: "PORTABLE_ARTIFACT_MISSING",
    includes: ["No portable Model Farm artifact", DIST, "TOOLBOX_ROUTER_MCP_PORTABLE_EXE"],
  });
  await assertRejects(resolverFor(withArtifacts({}, ["1.2.3"])).resolve({ sourceRoot: "D:/No/Such/Source" }), {
    code: "PORTABLE_ARTIFACT_MISSING",
    includes: ["D:/No/Such/Source/dist"],
  });

  const ambiguous = `${DIST}/ModelFarm-Portable-1.2.3.exe`;
  const ambiguousFiles = {
    [ambiguous]: { content: "a" },
    [`${DIST}/ModelFarm-Portable-1.2.3.EXE`]: { content: "b" },
    [`${DIST}/SHA256SUMS.txt`]: { content: `${sha256("a")}  ModelFarm-Portable-1.2.3.exe\n` },
  };
  const error = await assertRejects(resolverFor(ambiguousFiles).resolve(), {
    code: "PORTABLE_ARTIFACT_AMBIGUOUS",
    includes: ["Ambiguous portable Model Farm artifacts for version 1.2.3", DIST, "TOOLBOX_ROUTER_MCP_PORTABLE_EXE"],
  });
  assert.equal(error.message.includes(sha256("a")), false);

  const malformed = withArtifacts({}, ["1.2.3", "1.2.10"]);
  malformed[`${DIST}/ModelFarm-Portable-1.3.exe`] = { content: "newest-but-malformed" };
  await assertRejects(resolverFor(malformed).resolve(), {
    code: "PORTABLE_ARTIFACT_MALFORMED",
    includes: [`${DIST}/ModelFarm-Portable-1.3.exe`],
  });
  const newestMalformed = withArtifacts({}, ["1.2.3"]);
  newestMalformed[`${DIST}/ModelFarm-Portable-next.exe`] = { content: "newest-but-malformed" };
  await assertRejects(resolverFor(newestMalformed).resolve(), { code: "PORTABLE_ARTIFACT_MALFORMED" });
});

test("artifact fallback validates SHA256SUMS.txt, .sha256, and receipt sidecars", async () => {
  const name = "ModelFarm-Portable-1.2.3.exe";
  const artifact = { [`${DIST}/${name}`]: { content: "artifact-bytes-1.2.3" } };

  // No evidence at all: refuse rather than trust the file.
  await assertRejects(resolverFor(artifact).resolve(), {
    code: "PORTABLE_ARTIFACT_UNVERIFIED",
    includes: [`${DIST}/${name}`, "SHA256SUMS.txt entry", `${name}.sha256`, `${name}.receipt.json`],
  });

  // Sums mismatch.
  const mismatchedSums = { ...artifact, [`${DIST}/SHA256SUMS.txt`]: { content: `${"e".repeat(64)}  ${name}\n` } };
  await assertRejects(resolverFor(mismatchedSums).resolve(), {
    code: "PORTABLE_ARTIFACT_CHECKSUM_MISMATCH",
    includes: [name, "e".repeat(64), sha256("artifact-bytes-1.2.3")],
  });

  // Candidate absent from an existing sums file: not verified, fail even with an older listed build.
  const unlisted = withArtifacts({}, ["1.2.2"]);
  unlisted[`${DIST}/${name}`] = { content: "artifact-bytes-1.2.3" };
  unlisted[`${DIST}/${name}.sha256`] = { content: `${sha256("artifact-bytes-1.2.3")}\n` };
  await assertRejects(resolverFor(unlisted).resolve(), {
    code: "PORTABLE_ARTIFACT_UNVERIFIED",
    includes: [`${name} is not listed in ${DIST}/SHA256SUMS.txt`],
  });

  // Valid bare .sha256 sidecar.
  const sidecarOnly = { ...artifact, [`${DIST}/${name}.sha256`]: { content: `${sha256("artifact-bytes-1.2.3")}\r\n` } };
  const sidecar = await resolverFor(sidecarOnly).resolve();
  assert.deepEqual(sidecar.verification.evidence, [`${name}.sha256`]);

  // Sidecar mismatch.
  await assertRejects(
    resolverFor({ ...artifact, [`${DIST}/${name}.sha256`]: { content: `${"f".repeat(64)}  ${name}\n` } }).resolve(),
    { code: "PORTABLE_ARTIFACT_CHECKSUM_MISMATCH", includes: [`${name}.sha256`] },
  );
  // Sidecar naming another file.
  await assertRejects(
    resolverFor({ ...artifact, [`${DIST}/${name}.sha256`]: { content: `${sha256("artifact-bytes-1.2.3")}  other.exe\n` } }).resolve(),
    { code: "PORTABLE_ARTIFACT_EVIDENCE_MALFORMED" },
  );
  // Malformed sidecar digest.
  await assertRejects(
    resolverFor({ ...artifact, [`${DIST}/${name}.sha256`]: { content: "not-a-digest\n" } }).resolve(),
    { code: "PORTABLE_ARTIFACT_EVIDENCE_MALFORMED" },
  );

  // Valid receipt.
  const receiptOnly = {
    ...artifact,
    [`${DIST}/${name}.receipt.json`]: { content: JSON.stringify(receiptFor(name, "artifact-bytes-1.2.3", { extra: "tolerated" })) },
  };
  const receipt = await resolverFor(receiptOnly).resolve();
  assert.deepEqual(receipt.verification.evidence, [`${name}.receipt.json`]);
  assert.equal(receipt.verification.bytes, Buffer.byteLength("artifact-bytes-1.2.3"));
  assert.equal(receipt.verification.appVersion, "1.2.3");

  // Every present piece of evidence must agree.
  const allEvidence = {
    ...receiptOnly,
    [`${DIST}/SHA256SUMS.txt`]: { content: `${sha256("artifact-bytes-1.2.3")}  ${name}\n` },
    [`${DIST}/${name}.sha256`]: { content: sha256("artifact-bytes-1.2.3") },
  };
  assert.deepEqual((await resolverFor(allEvidence).resolve()).verification.evidence, ["SHA256SUMS.txt", `${name}.receipt.json`, `${name}.sha256`]);
  await assertRejects(
    resolverFor({ ...allEvidence, [`${DIST}/${name}.sha256`]: { content: "0".repeat(64) } }).resolve(),
    { code: "PORTABLE_ARTIFACT_CHECKSUM_MISMATCH" },
  );

  // Receipt disagreements.
  const disagreements = [
    [{ format: "other-format" }, "format must be"],
    [{ formatVersion: 2 }, "formatVersion must be 1"],
    [{ artifactName: "ModelFarm-Portable-1.2.2.exe" }, "artifactName must be"],
    [{ appVersion: "1.2.4" }, `appVersion must be "1.2.3"`],
    [{ appVersion: "not-semver" }, "appVersion must be"],
    [{ bytes: 1 }, "bytes must be"],
    [{ sha256: "0".repeat(64) }, "sha256 must equal the artifact digest"],
    [{ sha256: sha256("artifact-bytes-1.2.3").toUpperCase() }, "sha256 must equal"],
  ];
  for (const [overrides, fragment] of disagreements) {
    const broken = {
      ...artifact,
      [`${DIST}/${name}.receipt.json`]: { content: JSON.stringify(receiptFor(name, "artifact-bytes-1.2.3", overrides)) },
    };
    await assertRejects(resolverFor(broken).resolve(), { code: "PORTABLE_ARTIFACT_RECEIPT_MISMATCH", includes: [fragment] });
  }
  await assertRejects(
    resolverFor({ ...artifact, [`${DIST}/${name}.receipt.json`]: { content: "{broken" } }).resolve(),
    { code: "PORTABLE_ARTIFACT_RECEIPT_MALFORMED", includes: ["not valid JSON"] },
  );
  await assertRejects(
    resolverFor({ ...artifact, [`${DIST}/${name}.receipt.json`]: { content: "[]" } }).resolve(),
    { code: "PORTABLE_ARTIFACT_RECEIPT_MALFORMED", includes: ["not a JSON object"] },
  );
});

test("artifact fallback prefers receipt-only verification when no sums file exists and fails a malformed sums file", async () => {
  const name = "ModelFarm-Portable-1.2.3.exe";
  const artifact = { [`${DIST}/${name}`]: { content: "artifact-bytes-1.2.3" } };
  const malformedSums = { ...artifact, [`${DIST}/SHA256SUMS.txt`]: { content: "garbage line\n" } };
  await assertRejects(resolverFor(malformedSums).resolve(), { code: "PORTABLE_ARTIFACT_EVIDENCE_MALFORMED", includes: ["Malformed SHA256SUMS.txt line 1"] });

  const unreadable = resolverFor(artifact);
  await assertRejects(
    unreadable.resolve({
      readFile: async (path) => {
        if (path === `${DIST}/SHA256SUMS.txt`) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        throw enoent(path);
      },
    }),
    { code: "PORTABLE_ARTIFACT_EVIDENCE_UNREADABLE", includes: ["Could not read", "EACCES"] },
  );
});

test("verified resolution emits the Router-compatible portable artifact receipt", async () => {
  const name = "ModelFarm-Portable-1.2.3.exe";
  const bytes = Buffer.byteLength("artifact-bytes-1.2.3");
  const digest = sha256("artifact-bytes-1.2.3");
  const artifact = { [`${DIST}/${name}`]: { content: "artifact-bytes-1.2.3" } };

  const receiptBacked = await resolverFor({
    ...artifact,
    [`${DIST}/${name}.receipt.json`]: { content: JSON.stringify(receiptFor(name, "artifact-bytes-1.2.3")) },
  }).resolve();
  assert.deepEqual(receiptBacked.verification.receipt, {
    format: RECEIPT_FORMAT,
    formatVersion: RECEIPT_FORMAT_VERSION,
    artifactName: name,
    appVersion: "1.2.3",
    bytes,
    sha256: digest,
  });
  assert.deepEqual(Object.keys(receiptBacked.verification.receipt), [
    "format",
    "formatVersion",
    "artifactName",
    "appVersion",
    "bytes",
    "sha256",
  ]);

  // The same six fields come back for a sums-only candidate, so the receipt shape is
  // Router's contract rather than a passthrough of whatever sidecar was found.
  const sumsBacked = await resolverFor(withArtifacts({}, ["1.2.3"])).resolve();
  assert.deepEqual(sumsBacked.verification.receipt, receiptBacked.verification.receipt);
  assert.equal(sumsBacked.verification.receipt.sha256, sumsBacked.verification.receipt.sha256.toLowerCase());

  // A receipt Router emits is accepted unchanged by the shared verifier contract, which
  // is what Task 6 packaging will write beside the executable.
  const emitted = createPortableArtifactReceipt({
    artifactName: name,
    appVersion: "1.2.3",
    bytes: sumsBacked.verification.bytes,
    sha256: sumsBacked.verification.sha256,
  });
  assert.deepEqual(receiptDisagreements(emitted, { artifactName: name, appVersion: "1.2.3", bytes, sha256: digest }), []);
  const roundTripped = await verifyPortableArtifact(`${DIST}/${name}`, {
    required: true,
    appVersion: "1.2.3",
    readFile: async (path) => {
      if (path === `${DIST}/${name}.receipt.json`) return Buffer.from(JSON.stringify(emitted));
      throw enoent(path);
    },
    stat: async () => ({ size: bytes, isFile: () => true }),
    hashFile: async () => digest,
  });
  assert.equal(roundTripped.verified, true);
  assert.deepEqual(roundTripped.evidence, [`${name}.receipt.json`]);
  assert.deepEqual(roundTripped.receipt, emitted);

  // No version, no receipt: an explicit non-artifact path stays unverified evidence-free.
  const explicitName = "Model Farm.exe";
  const unverified = await resolverFor({
    [`${DIST}/${explicitName}`]: { content: "portable-bytes" },
    [`${DIST}/${SHA256SUMS_FILENAME}`]: { content: `${digest}  ${name}\n` },
  }, { TOOLBOX_ROUTER_MCP_PORTABLE_EXE: `${DIST}/${explicitName}` }).resolve();
  assert.deepEqual(unverified.verification, { required: false, evidence: [], verified: false });
  assert.equal("receipt" in unverified.verification, false);

  // The receipt constructor refuses to emit a contract-violating receipt.
  for (const invalid of [
    { artifactName: "", appVersion: "1.2.3", bytes, sha256: digest },
    { artifactName: name, appVersion: "not-semver", bytes, sha256: digest },
    { artifactName: name, appVersion: "1.2.3", bytes: -1, sha256: digest },
    { artifactName: name, appVersion: "1.2.3", bytes: 1.5, sha256: digest },
    { artifactName: name, appVersion: "1.2.3", bytes, sha256: digest.toUpperCase() },
    { artifactName: name, appVersion: "1.2.3", bytes, sha256: "nope" },
  ]) {
    assert.throws(() => createPortableArtifactReceipt(invalid), (error) => {
      assert.equal(error.code, "PORTABLE_ARTIFACT_RECEIPT_INVALID");
      assert.equal(error.message.includes(digest), false, "the rejection must not echo the rejected digest");
      return true;
    });
  }
});

test("prepareMcpRuntime resolves the artifact before spawning and preserves extraction, environment, and cleanup behavior", async () => {
  const config = parseConfig({ TOOLBOX_ROUTER_MCP_RUNTIME: "portable" });
  const gui = new EventEmitter();
  gui.exitCode = null;
  gui.signalCode = null;
  gui.kill = () => {
    queueMicrotask(() => {
      gui.exitCode = 0;
      gui.emit("exit", 0, null);
    });
    return true;
  };
  let spawnedCommand;
  let spawnOptions;
  const events = [];
  const files = withArtifacts({}, ["1.2.3", "1.10.0-rc.1", "1.10.0"]);

  const prepared = await prepareMcpRuntime(config, {
    env: { PATH: "kept-path", TEMP: "C:/Users/test/AppData/Local/Temp", ELECTRON_RUN_AS_NODE: "1" },
    tempRoot: "D:/Temp",
    spawnImpl: (command, _args, options) => {
      events.push("spawn");
      spawnedCommand = command;
      spawnOptions = options;
      return gui;
    },
    readFile: async (path) => {
      const fs = createFakeFileSystem(files);
      return fs.readFile(path);
    },
    statImpl: async (path) => createFakeFileSystem(files).statImpl(path),
    hashFile: async (path) => createFakeFileSystem(files).hashFile(path),
    readdirImpl: async (root) => {
      events.push(`readdir:${root}`);
      return createFakeFileSystem(files).readdirImpl(root);
    },
    findPortableRuntimeImpl: async ({ tempRoot, baseline }) => {
      events.push(`find:${tempRoot}:${[...baseline].join(",")}`);
      return {
        runtime: "portable",
        command: "D:/Temp/extracted/Model Farm.exe",
        args: ["D:/Temp/extracted/resources/app.asar/dist/index.js"],
        cwd: "D:/Temp/extracted",
        extractDir: "D:/Temp/extracted",
      };
    },
  });

  assert.equal(spawnedCommand, `${DIST}/ModelFarm-Portable-1.10.0.exe`);
  assert.equal(prepared.portableExe, `${DIST}/ModelFarm-Portable-1.10.0.exe`);
  assert.equal(prepared.portableSource, "artifact");
  assert.equal(prepared.verification.verified, true);
  assert.equal(events[0], `readdir:${DIST}`);
  assert.ok(events.indexOf("spawn") < events.indexOf("find:D:/Temp:"), "the artifact must be resolved and spawned before extraction polling");
  assert.equal(events.at(-1), "find:D:/Temp:");
  assert.equal(spawnOptions.cwd, "D:/Projects/toolbox/toolbox-router/portable-home");
  assert.equal(spawnOptions.env.PATH, "kept-path");
  assert.equal(spawnOptions.env.TEMP, "D:/Temp");
  assert.equal(spawnOptions.env.TMP, "D:/Temp");
  assert.equal(spawnOptions.env.PORTABLE_EXECUTABLE_DIR, "D:/Projects/toolbox/toolbox-router/portable-home");
  assert.equal(spawnOptions.env.TOOLBOX_MCP_HOME, config.mcpHome);
  assert.equal(spawnOptions.env.TOOLBOX_MCP_PORT, "0");
  assert.equal("ELECTRON_RUN_AS_NODE" in spawnOptions.env, false);
  assert.equal(prepared.gui, gui);
  assert.equal(prepared.extractDir, "D:/Temp/extracted");

  await stopLaunchedProcess(gui, 100);
  assert.equal(gui.exitCode, 0);
  await stopLaunchedProcess(gui, 100);
});

test("prepareMcpRuntime fails before spawning when resolution fails", async () => {
  const config = parseConfig({ TOOLBOX_ROUTER_MCP_RUNTIME: "portable" });
  let spawns = 0;
  await assert.rejects(
    prepareMcpRuntime(config, {
      env: {},
      tempRoot: "D:/Temp",
      spawnImpl: () => {
        spawns += 1;
      },
      readFile: async (path) => {
        throw enoent(path);
      },
      statImpl: async (path) => {
        throw enoent(path);
      },
      readdirImpl: async () => [],
      hashFile: async () => "0".repeat(64),
    }),
    (error) => {
      assert.equal(error.code, "PORTABLE_ARTIFACT_MISSING");
      assert.ok(error.message.includes(DIST));
      return true;
    },
  );
  assert.equal(spawns, 0);
});

test("production code contains no hard-coded portable version assumption", async () => {
  const sources = [
    "../scripts/launch-spike.mjs",
    "../scripts/portable-artifact.mjs",
    "../scripts/configure-qoder.mjs",
    "../scripts/verify-portable.mjs",
    "../scripts/verify-live-flow.mjs",
    "../scripts/verify-local-mcp.mjs",
    "../scripts/build-portable.ps1",
    "../src/config.mjs",
    "../src/server.mjs",
  ];
  for (const source of sources) {
    const text = await readFile(new URL(source, import.meta.url), "utf8");
    assert.equal(text.includes("DEFAULT_PORTABLE_EXE"), false, `${source} must not define DEFAULT_PORTABLE_EXE`);
    assert.equal(text.includes("0.9.25"), false, `${source} must not assume portable version 0.9.25`);
    assert.equal(/ModelFarm-Portable-\d+\.\d+\.\d+/.test(text), false, `${source} must not embed a concrete portable version`);
    assert.equal(/TOOLBOX_ROUTER_MCP_PORTABLE_EXE\s*=\s*["'`]/.test(text), false, `${source} must not embed a portable executable literal`);
  }
});
