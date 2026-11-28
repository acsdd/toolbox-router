import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

// Pure, injectable pieces of the portable runtime resolution used by launch-spike.mjs:
// semantic-version artifact selection, checksum/receipt verification, and discovery
// schema-v1 evaluation. Nothing here reads process.env, spawns, or logs, and no
// function returns secret-bearing fields from discovery records or receipts.

export const PORTABLE_ARTIFACT_PREFIX = "ModelFarm-Portable-";
export const PORTABLE_ARTIFACT_SUFFIX = ".exe";
export const SHA256SUMS_FILENAME = "SHA256SUMS.txt";
export const RECEIPT_FORMAT = "toolbox-portable-artifact";
export const RECEIPT_FORMAT_VERSION = 1;
export const DISCOVERY_SCHEMA_VERSION = 1;
export const DISCOVERY_REQUIRED_CAPABILITY = "toolbox-control";

const SHA256_HEX = /^[0-9a-f]{64}$/;
const NUMERIC_IDENTIFIER = /^(0|[1-9]\d*)$/;
// Official semver.org grammar. Build metadata is accepted but never affects precedence.
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

export function normalizePath(path) {
  return path.replaceAll("\\", "/").replace(/\/+$/, "");
}

export function portableError(code, message) {
  return Object.assign(new Error(message), { code });
}

function describeCode(error) {
  return typeof error?.code === "string" ? error.code : "unknown error";
}

function describeValue(value) {
  if (value === undefined) return "missing";
  if (typeof value === "string") return `found ${JSON.stringify(value.slice(0, 128))}${value.length > 128 ? "..." : ""}`;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return `found ${String(value)}`;
  return `found ${Array.isArray(value) ? "an array" : "an object"}`;
}

function stripByteOrderMark(text) {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

export function parseSemver(value) {
  if (typeof value !== "string") return undefined;
  const match = SEMVER.exec(value);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
    build: match[5] ?? "",
  };
}

function compareIdentifiers(left, right) {
  if (left === right) return 0;
  const leftNumeric = NUMERIC_IDENTIFIER.test(left);
  const rightNumeric = NUMERIC_IDENTIFIER.test(right);
  if (leftNumeric && rightNumeric) return Number(left) - Number(right);
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left < right ? -1 : 1;
}

export function compareSemver(left, right) {
  const a = typeof left === "string" ? parseSemver(left) : left;
  const b = typeof right === "string" ? parseSemver(right) : right;
  if (!a || !b) throw new TypeError("compareSemver requires two semantic versions");
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] - b[key];
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    if (a.prerelease.length === b.prerelease.length) return 0;
    return a.prerelease.length ? -1 : 1;
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    if (a.prerelease[index] === undefined) return -1;
    if (b.prerelease[index] === undefined) return 1;
    const compared = compareIdentifiers(a.prerelease[index], b.prerelease[index]);
    if (compared !== 0) return compared;
  }
  return 0;
}

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

// Returns undefined when the name is not a ModelFarm-Portable-*.exe file at all,
// { version, parsed } for a well-formed artifact name, and { malformed: true }
// when the name has the artifact shape but its version is not a semantic version.
export function parsePortableArtifactName(name) {
  if (typeof name !== "string") return undefined;
  if (!name.toLowerCase().startsWith(PORTABLE_ARTIFACT_PREFIX.toLowerCase())) return undefined;
  if (!name.toLowerCase().endsWith(PORTABLE_ARTIFACT_SUFFIX.toLowerCase())) return undefined;
  const version = name.slice(PORTABLE_ARTIFACT_PREFIX.length, name.length - PORTABLE_ARTIFACT_SUFFIX.length);
  const parsed = parseSemver(version);
  if (!parsed) return { malformed: true };
  return { version, parsed };
}

// Picks the newest ModelFarm-Portable-<semver>.exe from a list of file names.
// Enumeration order never affects the result: candidates are sorted by semantic
// version, and any malformed artifact-shaped name or same-version tie fails
// instead of silently selecting an older build.
export function selectLatestPortableArtifact(names, { directory = "" } = {}) {
  const candidates = [];
  for (const name of names) {
    const parsed = parsePortableArtifactName(name);
    if (!parsed) continue;
    if (parsed.malformed) {
      throw portableError(
        "PORTABLE_ARTIFACT_MALFORMED",
        `Malformed portable Model Farm artifact name; expected ${PORTABLE_ARTIFACT_PREFIX}<major.minor.patch[-prerelease]>${PORTABLE_ARTIFACT_SUFFIX}: ${label(directory, name)}`,
      );
    }
    candidates.push({ name, version: parsed.version, parsed: parsed.parsed });
  }
  if (candidates.length === 0) {
    throw portableError(
      "PORTABLE_ARTIFACT_MISSING",
      `No portable Model Farm artifact (${PORTABLE_ARTIFACT_PREFIX}<version>${PORTABLE_ARTIFACT_SUFFIX}) found in ${directory || "the artifact directory"}; set TOOLBOX_ROUTER_MCP_PORTABLE_EXE or TOOLBOX_ROUTER_MCP_PORTABLE_DIR`,
    );
  }
  candidates.sort((a, b) => compareSemver(b.parsed, a.parsed) || compareStrings(a.name, b.name));
  const latest = candidates[0];
  const ties = candidates.filter((candidate) => compareSemver(candidate.parsed, latest.parsed) === 0);
  if (ties.length > 1) {
    throw portableError(
      "PORTABLE_ARTIFACT_AMBIGUOUS",
      `Ambiguous portable Model Farm artifacts for version ${latest.version} in ${directory || "the artifact directory"}: ${ties
        .map((candidate) => candidate.name)
        .join(", ")}; set TOOLBOX_ROUTER_MCP_PORTABLE_EXE to choose one`,
    );
  }
  return { name: latest.name, version: latest.version };
}

function label(directory, name) {
  return directory ? normalizePath(join(directory, name)) : name;
}

// Parses standard sha256sum output: `<sha256>  <filename>` (text mode) or
// `<sha256> *<filename>` (binary mode). Blank lines and '#' comments are tolerated.
export function parseSha256Sums(text, path = SHA256SUMS_FILENAME) {
  const entries = new Map();
  for (const [index, rawLine] of String(text).split(/\r?\n/).entries()) {
    const line = stripByteOrderMark(rawLine).trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line);
    if (!match) {
      throw portableError(
        "PORTABLE_ARTIFACT_EVIDENCE_MALFORMED",
        `Malformed ${SHA256SUMS_FILENAME} line ${index + 1} in ${path}; expected "<sha256>  <filename>"`,
      );
    }
    const filename = match[2].trim().replace(/^\.\//, "");
    if (!filename) {
      throw portableError(
        "PORTABLE_ARTIFACT_EVIDENCE_MALFORMED",
        `Malformed ${SHA256SUMS_FILENAME} line ${index + 1} in ${path}; missing filename`,
      );
    }
    entries.set(filename, match[1].toLowerCase());
  }
  return entries;
}

// Accepts a bare lowercase digest, optionally followed by the artifact name
// (the `sha256sum <file>` single-line form).
export function parseSha256Sidecar(text, artifactPath, artifactName) {
  const path = `${artifactPath}.sha256`;
  const lines = String(text).split(/\r?\n/).map((line) => stripByteOrderMark(line).trim()).filter(Boolean);
  if (lines.length !== 1) {
    throw portableError("PORTABLE_ARTIFACT_EVIDENCE_MALFORMED", `Malformed SHA-256 sidecar ${path}; expected one digest line`);
  }
  const match = /^([0-9a-fA-F]{64})(?:\s+\*?(.*))?$/.exec(lines[0]);
  if (!match) {
    throw portableError("PORTABLE_ARTIFACT_EVIDENCE_MALFORMED", `Malformed SHA-256 sidecar ${path}; expected a 64-character SHA-256 digest`);
  }
  if (match[2] && match[2] !== artifactName) {
    throw portableError(
      "PORTABLE_ARTIFACT_EVIDENCE_MALFORMED",
      `SHA-256 sidecar ${path} names ${JSON.stringify(match[2].slice(0, 128))} instead of ${artifactName}`,
    );
  }
  return match[1].toLowerCase();
}

export function parsePortableReceipt(text, artifactPath) {
  const path = `${artifactPath}.receipt.json`;
  let record;
  try {
    record = JSON.parse(stripByteOrderMark(String(text)));
  } catch {
    throw portableError("PORTABLE_ARTIFACT_RECEIPT_MALFORMED", `Portable artifact receipt is not valid JSON: ${path}`);
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw portableError("PORTABLE_ARTIFACT_RECEIPT_MALFORMED", `Portable artifact receipt is not a JSON object: ${path}`);
  }
  return record;
}

// Builds the Router-compatible portable artifact receipt. Task 6 packaging writes
// exactly this shape beside each portable executable and Router validates any sidecar
// it finds against it, so both sides share one constructor. The field set is closed:
// format, formatVersion, artifactName, appVersion, exact bytes, lowercase sha256.
export function createPortableArtifactReceipt({ artifactName, appVersion, bytes, sha256: digest } = {}) {
  if (typeof artifactName !== "string" || !artifactName) {
    throw portableError("PORTABLE_ARTIFACT_RECEIPT_INVALID", "Portable artifact receipt requires an artifactName");
  }
  if (!parseSemver(appVersion)) {
    throw portableError(
      "PORTABLE_ARTIFACT_RECEIPT_INVALID",
      `Portable artifact receipt appVersion must be a semantic version (found ${describeValue(appVersion)})`,
    );
  }
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw portableError(
      "PORTABLE_ARTIFACT_RECEIPT_INVALID",
      `Portable artifact receipt bytes must be a non-negative integer (found ${describeValue(bytes)})`,
    );
  }
  if (typeof digest !== "string" || !SHA256_HEX.test(digest)) {
    throw portableError("PORTABLE_ARTIFACT_RECEIPT_INVALID", "Portable artifact receipt sha256 must be 64 lowercase hex characters");
  }
  return {
    format: RECEIPT_FORMAT,
    formatVersion: RECEIPT_FORMAT_VERSION,
    artifactName,
    appVersion,
    bytes,
    sha256: digest,
  };
}

// Validates the shared packaging contract: format, formatVersion, artifactName,
// appVersion, bytes, and sha256 must all agree with the selected file. Only the
// expected (contract-derived) values and truncated typed contract fields are
// ever echoed; unknown receipt fields are ignored and never surfaced.
export function receiptDisagreements(record, expected) {
  const problems = [];
  if (record.format !== RECEIPT_FORMAT) {
    problems.push(`format must be "${RECEIPT_FORMAT}" (${describeValue(record.format)})`);
  }
  if (record.formatVersion !== RECEIPT_FORMAT_VERSION) {
    problems.push(`formatVersion must be ${RECEIPT_FORMAT_VERSION} (${describeValue(record.formatVersion)})`);
  }
  if (record.artifactName !== expected.artifactName) {
    problems.push(`artifactName must be "${expected.artifactName}" (${describeValue(record.artifactName)})`);
  }
  const expectedVersion = expected.appVersion ?? "<semantic version>";
  if (!parseSemver(record.appVersion) || (expected.appVersion !== undefined && record.appVersion !== expected.appVersion)) {
    problems.push(`appVersion must be "${expectedVersion}" (${describeValue(record.appVersion)})`);
  }
  if (!Number.isSafeInteger(record.bytes) || record.bytes < 0 || record.bytes !== expected.bytes) {
    problems.push(`bytes must be ${expected.bytes} (${describeValue(record.bytes)})`);
  }
  if (typeof record.sha256 !== "string" || !SHA256_HEX.test(record.sha256) || record.sha256 !== expected.sha256) {
    problems.push(`sha256 must equal the artifact digest ${expected.sha256} (${describeValue(record.sha256)})`);
  }
  return problems;
}

async function readOptionalText(path, readFile) {
  try {
    const content = await readFile(path);
    return stripByteOrderMark(Buffer.isBuffer(content) ? content.toString("utf8") : String(content));
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return undefined;
    throw portableError(
      "PORTABLE_ARTIFACT_EVIDENCE_UNREADABLE",
      `Could not read ${normalizePath(path)} (${describeCode(error)})`,
    );
  }
}

export async function sha256File(filePath) {
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

// Verifies one portable executable against whatever evidence exists beside it:
// SHA256SUMS.txt, <artifact>.sha256, and <artifact>.receipt.json. Every piece of
// present evidence must validate. With `required` (artifact fallback) the candidate
// must be covered by at least one of them and must be listed in an existing sums
// file; explicit paths tolerate a sums file that simply does not mention them.
export async function verifyPortableArtifact(
  filePath,
  { required = false, appVersion, readFile = fsReadFile, stat = fsStat, hashFile = sha256File } = {},
) {
  const artifactPath = normalizePath(filePath);
  const artifactName = basename(artifactPath);
  const directory = dirname(artifactPath);
  const evidence = [];

  const sumsPath = normalizePath(join(directory, SHA256SUMS_FILENAME));
  const sumsText = await readOptionalText(sumsPath, readFile);
  let sumsDigest;
  if (sumsText !== undefined) {
    sumsDigest = parseSha256Sums(sumsText, sumsPath).get(artifactName);
    if (sumsDigest === undefined) {
      if (required) {
        throw portableError(
          "PORTABLE_ARTIFACT_UNVERIFIED",
          `Portable Model Farm artifact ${artifactName} is not listed in ${sumsPath}; refusing an unverified artifact`,
        );
      }
    } else {
      evidence.push(SHA256SUMS_FILENAME);
    }
  }

  let receipt;
  const receiptText = await readOptionalText(`${artifactPath}.receipt.json`, readFile);
  if (receiptText !== undefined) {
    receipt = parsePortableReceipt(receiptText, artifactPath);
    evidence.push(`${artifactName}.receipt.json`);
  }

  let sidecarDigest;
  const sidecarText = await readOptionalText(`${artifactPath}.sha256`, readFile);
  if (sidecarText !== undefined) {
    sidecarDigest = parseSha256Sidecar(sidecarText, artifactPath, artifactName);
    evidence.push(`${artifactName}.sha256`);
  }

  if (evidence.length === 0) {
    if (required) {
      throw portableError(
        "PORTABLE_ARTIFACT_UNVERIFIED",
        `Portable Model Farm artifact ${artifactPath} has no ${SHA256SUMS_FILENAME} entry, ${artifactName}.sha256 sidecar, or ${artifactName}.receipt.json; refusing an unverified artifact`,
      );
    }
    return { required, evidence, verified: false };
  }

  let size;
  try {
    size = (await stat(artifactPath)).size;
  } catch (error) {
    throw portableError(
      "PORTABLE_ARTIFACT_UNREADABLE",
      `Portable Model Farm artifact could not be inspected: ${artifactPath} (${describeCode(error)})`,
    );
  }
  const actualDigest = await hashFile(artifactPath);
  if (typeof actualDigest !== "string" || !SHA256_HEX.test(actualDigest)) {
    throw portableError("PORTABLE_ARTIFACT_HASH_INVALID", `Portable Model Farm artifact did not produce a SHA-256 digest: ${artifactPath}`);
  }
  if (sumsDigest !== undefined && sumsDigest !== actualDigest) {
    throw portableError(
      "PORTABLE_ARTIFACT_CHECKSUM_MISMATCH",
      `SHA-256 mismatch for ${artifactPath}: ${SHA256SUMS_FILENAME} lists ${sumsDigest} but the file hashes to ${actualDigest}`,
    );
  }
  if (sidecarDigest !== undefined && sidecarDigest !== actualDigest) {
    throw portableError(
      "PORTABLE_ARTIFACT_CHECKSUM_MISMATCH",
      `SHA-256 mismatch for ${artifactPath}: ${artifactName}.sha256 lists ${sidecarDigest} but the file hashes to ${actualDigest}`,
    );
  }
  if (receipt) {
    const problems = receiptDisagreements(receipt, { artifactName, appVersion, bytes: size, sha256: actualDigest });
    if (problems.length > 0) {
      throw portableError(
        "PORTABLE_ARTIFACT_RECEIPT_MISMATCH",
        `Portable artifact receipt for ${artifactPath} disagrees with the selected file: ${problems.join("; ")}`,
      );
    }
  }

  const version = appVersion ?? (receipt && parseSemver(receipt.appVersion) ? receipt.appVersion : undefined);
  // The receipt Router reports about the selected artifact is the same shape Task 6
  // packaging must emit, derived from the file itself rather than trusted blindly.
  const artifactReceipt = version ? createPortableArtifactReceipt({ artifactName, appVersion: version, bytes: size, sha256: actualDigest }) : undefined;
  return {
    required,
    evidence,
    verified: true,
    sha256: actualDigest,
    bytes: size,
    ...(version ? { appVersion: version } : {}),
    ...(artifactReceipt ? { receipt: artifactReceipt } : {}),
  };
}

// Evaluates one portable discovery schema-v1 record. The returned object only
// ever carries the executable path and app version; control tokens, MCP launch
// details, panel origins, and the raw record are never returned.
export function evaluatePortableDiscovery(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return { compatible: false, reason: "record is not a JSON object" };
  }
  if (record.schemaVersion !== DISCOVERY_SCHEMA_VERSION) {
    return { compatible: false, reason: "schemaVersion is not 1" };
  }
  if (record.installKind !== "portable") {
    return { compatible: false, reason: "installKind is not portable" };
  }
  if (!Array.isArray(record.apiVersions) || !record.apiVersions.includes(DISCOVERY_SCHEMA_VERSION)) {
    return { compatible: false, reason: "apiVersions does not include 1" };
  }
  if (!Array.isArray(record.capabilities) || !record.capabilities.includes(DISCOVERY_REQUIRED_CAPABILITY)) {
    return { compatible: false, reason: `capabilities does not include ${DISCOVERY_REQUIRED_CAPABILITY}` };
  }
  if (typeof record.executablePath !== "string" || !record.executablePath.trim()) {
    return { compatible: false, reason: "executablePath is missing" };
  }
  return {
    compatible: true,
    executablePath: normalizePath(record.executablePath.trim()),
    appVersion: typeof record.appVersion === "string" ? record.appVersion : undefined,
  };
}
