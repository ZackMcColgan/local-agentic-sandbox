import fs from "fs";
import path from "path";
import manifestJson from "./manifest.json";
import protocolContractJson from "./protocol-contract.json";
import {
  PROTOCOL_VERSION,
  PROTOCOL_CONTRACT_FILENAME,
  canonicalizeJson,
  computeBridgeSourceSha256 as computeBridgeSourceSha256Shared,
  computeProtocolContractSha256 as computeProtocolContractSha256FromDir,
  computeProtocolContractSha256FromObject,
  buildBridgeManifest,
  type BridgeManifest,
} from "./manifestDigest";

export {
  PROTOCOL_VERSION,
  PROTOCOL_CONTRACT_FILENAME,
  canonicalizeJson,
  computeProtocolContractSha256FromObject,
  buildBridgeManifest,
  type BridgeManifest,
};

/**
 * Deterministically computes the SHA-256 digest of source files in host-bridge.
 * Informational provenance digest only; compatibility is gated on protocolContractSha256.
 */
export function computeBridgeSourceSha256(targetDir?: string): string {
  return computeBridgeSourceSha256Shared(targetDir || __dirname);
}

/**
 * Computes the SHA-256 digest over the canonical (normalized) protocol-contract.json.
 * Uses the shared computation in manifestDigest.js; falls back to the bundled contract
 * JSON when called without targetDir in packaged runtimes (standalone web-ui / SEA exe).
 */
export function computeProtocolContractSha256(targetDir?: string): string {
  if (targetDir) {
    return computeProtocolContractSha256FromDir(targetDir);
  }
  const contractPath = path.join(__dirname, PROTOCOL_CONTRACT_FILENAME);
  if (fs.existsSync(contractPath)) {
    return computeProtocolContractSha256FromDir(__dirname);
  }
  return computeProtocolContractSha256FromObject(protocolContractJson);
}

export function getBridgeManifest(baseDir?: string): BridgeManifest {
  if (baseDir && fs.existsSync(path.join(baseDir, "manifest.json"))) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(baseDir, "manifest.json"), "utf8"));
      if (parsed.protocolVersion && parsed.bridgeSourceSha256) {
        return parsed as BridgeManifest;
      }
    } catch {}
  }

  if (manifestJson && manifestJson.protocolVersion && manifestJson.bridgeSourceSha256) {
    return manifestJson as BridgeManifest;
  }

  const target = baseDir || __dirname;
  const sha = computeBridgeSourceSha256Shared(target);
  const contractPath = path.join(target, PROTOCOL_CONTRACT_FILENAME);
  const protocolContractSha256 = fs.existsSync(contractPath)
    ? computeProtocolContractSha256FromDir(target)
    : !baseDir
      ? computeProtocolContractSha256FromObject(protocolContractJson)
      : undefined;

  return {
    protocolVersion: PROTOCOL_VERSION,
    ...(protocolContractSha256 ? { protocolContractSha256 } : {}),
    bridgeSourceSha256: sha,
  };
}
