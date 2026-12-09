"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PROTOCOL_VERSION = 1;
const PROTOCOL_CONTRACT_FILENAME = "protocol-contract.json";

/**
 * Produces a deterministic canonical JSON string with recursively sorted object
 * keys and no insignificant whitespace, so formatting or key-order edits to
 * protocol-contract.json do not change its digest.
 */
function canonicalizeJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeJson).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const key of keys) {
    if (value[key] === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalizeJson(value[key])}`);
  }
  return `{${parts.join(",")}}`;
}

/**
 * Computes the SHA-256 hex digest over a canonicalized protocol-contract value.
 */
function computeProtocolContractSha256FromObject(contractObj) {
  return crypto.createHash("sha256").update(canonicalizeJson(contractObj), "utf8").digest("hex");
}

/**
 * Reads protocol-contract.json from targetDir (defaulting to host-bridge/) and
 * returns the SHA-256 hex digest over its canonical normalized JSON representation.
 */
function computeProtocolContractSha256(targetDir) {
  const baseDir = targetDir || __dirname;
  const contractPath = path.join(baseDir, PROTOCOL_CONTRACT_FILENAME);
  if (!fs.existsSync(contractPath)) {
    throw new Error(`Protocol contract file not found: ${contractPath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(contractPath, "utf8"));
  return computeProtocolContractSha256FromObject(parsed);
}

/**
 * Deterministically computes the SHA-256 digest of source files in host-bridge.
 * Informational provenance digest only; compatibility is gated on protocolContractSha256.
 */
function computeBridgeSourceSha256(targetDir) {
  const baseDir = targetDir || __dirname;
  const sourceFiles = [];

  function scan(dir) {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(baseDir, fullPath).replace(/\\/g, "/");

      if (
        entry.name === "node_modules" ||
        entry.name === "dist" ||
        entry.name === "bin" ||
        entry.name === ".git" ||
        entry.name === "manifest.json" ||
        entry.name === "manifest.ts" ||
        entry.name === "manifestDigest.js" ||
        entry.name === "manifestDigest.d.ts" ||
        relPath.startsWith("dist/") ||
        relPath.startsWith("bin/") ||
        relPath.startsWith("scripts/")
      ) {
        continue;
      }

      if (entry.isDirectory()) {
        scan(fullPath);
      } else if (
        entry.isFile() &&
        (entry.name.endsWith(".ts") || entry.name.endsWith(".js") || entry.name.endsWith(".json"))
      ) {
        sourceFiles.push(relPath);
      }
    }
  }

  scan(baseDir);
  sourceFiles.sort();

  const hash = crypto.createHash("sha256");
  for (const rel of sourceFiles) {
    const fullPath = path.join(baseDir, rel);
    const content = fs.readFileSync(fullPath, "utf8").replace(/\r\n/g, "\n");
    hash.update(`FILE:${rel}\n`);
    hash.update(content);
    hash.update("\n");
  }

  return hash.digest("hex");
}

/**
 * Builds the complete bridge manifest payload from targetDir using the shared
 * contract and source digest computations.
 */
function buildBridgeManifest(targetDir) {
  const baseDir = targetDir || __dirname;
  return {
    protocolVersion: PROTOCOL_VERSION,
    protocolContractSha256: computeProtocolContractSha256(baseDir),
    bridgeSourceSha256: computeBridgeSourceSha256(baseDir),
  };
}

module.exports = {
  PROTOCOL_VERSION,
  PROTOCOL_CONTRACT_FILENAME,
  canonicalizeJson,
  computeProtocolContractSha256FromObject,
  computeProtocolContractSha256,
  computeBridgeSourceSha256,
  buildBridgeManifest,
};
