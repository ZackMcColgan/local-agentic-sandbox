export const PROTOCOL_VERSION: number;
export const PROTOCOL_CONTRACT_FILENAME: string;

export interface BridgeManifest {
  protocolVersion: number;
  protocolContractSha256?: string;
  bridgeSourceSha256: string;
}

export function canonicalizeJson(value: unknown): string;
export function computeProtocolContractSha256FromObject(contractObj: unknown): string;
export function computeProtocolContractSha256(targetDir?: string): string;
export function computeBridgeSourceSha256(targetDir?: string): string;
export function buildBridgeManifest(targetDir?: string): Required<BridgeManifest>;
