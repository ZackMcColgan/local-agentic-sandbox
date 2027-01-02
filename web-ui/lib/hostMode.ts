/**
 * Host Mode Manager & Client
 *
 * Dispatches host operations via the standalone host runner on the Windows PC
 * (http://127.0.0.1:8765 or http://host.docker.internal:8765).
 * Destructive actions require user approval stored purely in-memory.
 */

import crypto from "crypto";
import {
  getBridgeManifest,
  PROTOCOL_VERSION,
  type BridgeManifest,
} from "../../host-bridge/manifest";
import { issueApprovalToken } from "../../host-bridge/approvalToken";
import {
  checkBrowserProfilePathDenylist,
  BROWSER_PROFILE_PATH_DENIED_CODE,
} from "../../host-bridge/classifier";
import {
  classifyBrowserAction,
  extractDomainsFromPrompt,
  getRegistrableDomain,
  isDomainAllowed,
  isTaintEscalatedHostTool,
  normalizeDomainHost,
  type BrowserActionRiskCategory,
  type BrowserClassificationContext,
  type BrowserClassificationResult,
  type BrowserElementMetadata,
  type BrowserFormFieldSummary,
} from "../../host-bridge/browserClassifier";
import { withDefaultLocalHostAllowlist } from "../../host-bridge/ssrfGuard";
import { computeUnifiedFileDiff, TurnFileDiff } from "./chatDiffs";
import { getHostSettings, type BrowserProfileMode } from "./hostSettings";
import { evaluateFileRestriction } from "./hostPathRestriction";
import { detectProtocolLeak, validateFilePayload } from "./subagents/fileMutationGateway";
import { publishPushEvent } from "./pushNotifications";

export interface BrowserPolicyPayload {
  allowedDomains?: string[];
  enforceAllowlist?: boolean;
  /** Owner-approved local host allowlist ("host" / "host:port") from host-settings.json. */
  localHostAllowlist?: readonly string[];
  allowDomainForSession?: boolean;
  threadId?: string;
  profileMode?: BrowserProfileMode;
  headed?: boolean;
  /** When true (temporary mode), suppress browser-ops.jsonl and in-memory recentActions logging. */
  skipAuditLog?: boolean;
  /** When true (temporary mode), force ephemeral browser profile and suppress audit logging. */
  temporary?: boolean;
}

export interface PendingBrowserHandoff {
  id: string;
  threadId: string;
  ownerKey: string;
  code?: string;
  reason: string;
  url?: string;
  title?: string;
  thumbnailBase64?: string;
  headed?: boolean;
  profileMode?: BrowserProfileMode;
  status: "pending" | "resumed";
  createdAt: number;
  expiresAt: number; // createdAt + 30 * 60 * 1000 (30 minutes)
}

export interface CoalescedApprovalAction {
  tool: string;
  args: Record<string, unknown>;
  riskReason?: string;
  targetDomain?: string;
  targetUrl?: string;
  elementRef?: string;
  elementName?: string;
  argsHash: string;
}

export interface HostApprovalRequest {
  id: string;
  threadId: string;
  tool: string;
  args: Record<string, unknown>;
  riskReason: string;
  status: "pending" | "approved" | "rejected";
  createdAt: number;
  expiresAt: number;
  category?: BrowserActionRiskCategory | string;
  targetDomain?: string;
  targetUrl?: string;
  elementRef?: string;
  elementName?: string;
  formSummary?: BrowserFormFieldSummary[];
  webContentTainted?: boolean;
  taintClass?: string;
  taintRememberable?: boolean;
  browserPolicy?: BrowserPolicyPayload;
  ownerKey?: string;
  coalesceKey?: string;
  coalescedCount?: number;
  coalescedActions?: CoalescedApprovalAction[];
}

export interface HostContinuationEntry {
  approvalId: string;
  threadId: string;
  tool: string;
  args: Record<string, unknown>;
  status: "executed" | "rejected" | "expired" | "error";
  result?: unknown;
  error?: string;
  createdAt: number;
  expiresAt: number; // createdAt + 5 * 60 * 1000 (5 minutes)
  webContentTainted?: boolean;
  taintClass?: string;
  taintRememberable?: boolean;
  allowDomainForSession?: boolean;
  targetDomain?: string;
  coalescedCount?: number;
  coalescedResults?: Array<{
    tool: string;
    args: Record<string, unknown>;
    status: "executed" | "error";
    result?: unknown;
    error?: string;
  }>;
}

// Strictly in-memory pending approvals & consumed ID tracking. Zero disk persistence.
const pendingApprovals = new Map<string, HostApprovalRequest>();
const consumedApprovalIds = new Set<string>();

// Strictly in-memory continuation buffer. Zero disk persistence.
const continuationBuffer = new Map<string, HostContinuationEntry>();

// Strictly in-memory per-thread browser domain allowlist. Zero disk persistence.
const threadBrowserAllowedDomains = new Map<string, Set<string>>();

/**
 * Owner-approved local host allowlist entries ("host" or "host:port"), read from
 * host-settings.json (the approval card persists here; Settings UI revokes here).
 * Model args can never populate this list — it is server/owner-owned configuration.
 */
export function getLocalHostAllowlistEntries(): readonly string[] {
  try {
    const settings = getHostSettings();
    // Host-level approval: configured entries + seeded local hosts (192.168.50.254, localhost).
    return withDefaultLocalHostAllowlist(settings.localHostAllowlist);
  } catch {
    return [];
  }
}

/**
 * Explicit loopback port allowlist (fixture/dev config) that pre-approves loopback
 * host:port targets without an owner card. Populated from
 * HOST_RUNNER_BROWSER_ALLOW_LOOPBACK_PORTS; never from model tool args.
 */
export function getPreApprovedLoopbackPorts(): readonly number[] {
  const raw = process.env.HOST_RUNNER_BROWSER_ALLOW_LOOPBACK_PORTS;
  if (typeof raw !== "string" || !raw.trim()) return [];
  const ports = new Set<number>();
  for (const item of raw.split(/[,\s]+/)) {
    const n = Number.parseInt(item, 10);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) ports.add(n);
  }
  return Array.from(ports);
}

// Strictly in-memory per-turn remembered taint approvals for safe same-class mutations.
interface TurnTaintGrant {
  approvalId: string;
  grantedAt: number;
}
const turnTaintGrants = new Map<string, Map<string, TurnTaintGrant>>();

export function recordTurnTaintGrant(
  threadId: string,
  taintClass: string,
  approvalId: string,
  now: number = Date.now()
): void {
  const key = (threadId || "general").trim() || "general";
  if (!taintClass || !approvalId) return;
  let byClass = turnTaintGrants.get(key);
  if (!byClass) {
    byClass = new Map<string, TurnTaintGrant>();
    turnTaintGrants.set(key, byClass);
  }
  byClass.set(taintClass, { approvalId, grantedAt: now });
}

export function getTurnTaintGrant(
  threadId: string,
  taintClass: string
): TurnTaintGrant | undefined {
  const key = (threadId || "general").trim() || "general";
  return turnTaintGrants.get(key)?.get(taintClass);
}

export function clearTurnTaintGrants(threadId: string): void {
  const key = (threadId || "general").trim() || "general";
  turnTaintGrants.delete(key);
}

// Strictly in-memory pending browser handoffs (30-min TTL). Zero disk persistence.
const pendingBrowserHandoffs = new Map<string, PendingBrowserHandoff>();
const consumedBrowserHandoffIds = new Set<string>();

export const BROWSER_HANDOFF_TTL_MS = 30 * 60 * 1000;

export function createPendingBrowserHandoff(
  threadId: string,
  opts: {
    ownerKey?: string;
    code?: string;
    reason: string;
    url?: string;
    title?: string;
    thumbnailBase64?: string;
    headed?: boolean;
    profileMode?: BrowserProfileMode;
  },
  now: number = Date.now()
): PendingBrowserHandoff {
  const id = `handoff-${crypto.randomUUID()}`;
  const handoff: PendingBrowserHandoff = {
    id,
    threadId,
    ownerKey: opts.ownerKey || threadId,
    ...(opts.code ? { code: opts.code } : {}),
    reason: opts.reason,
    ...(opts.url ? { url: opts.url } : {}),
    ...(opts.title ? { title: opts.title } : {}),
    ...(opts.thumbnailBase64 ? { thumbnailBase64: opts.thumbnailBase64 } : {}),
    ...(typeof opts.headed === "boolean" ? { headed: opts.headed } : {}),
    ...(opts.profileMode ? { profileMode: opts.profileMode } : {}),
    status: "pending",
    createdAt: now,
    expiresAt: now + BROWSER_HANDOFF_TTL_MS,
  };
  pendingBrowserHandoffs.set(id, handoff);
  return handoff;
}

export function getPendingBrowserHandoffs(
  threadId?: string,
  now: number = Date.now()
): PendingBrowserHandoff[] {
  for (const [id, entry] of pendingBrowserHandoffs.entries()) {
    if (entry.expiresAt <= now) {
      pendingBrowserHandoffs.delete(id);
      consumedBrowserHandoffIds.add(id);
    }
  }
  const all = Array.from(pendingBrowserHandoffs.values());
  if (threadId) {
    return all.filter((h) => h.threadId === threadId && h.status === "pending");
  }
  return all.filter((h) => h.status === "pending");
}

export type ConsumeBrowserHandoffResult =
  | { status: "not_found" }
  | { status: "conflict" }
  | { status: "expired"; handoff: PendingBrowserHandoff }
  | { status: "resumed"; handoff: PendingBrowserHandoff };

export function consumePendingBrowserHandoff(
  handoffId: string,
  now: number = Date.now()
): ConsumeBrowserHandoffResult {
  if (consumedBrowserHandoffIds.has(handoffId)) {
    return { status: "conflict" };
  }
  const entry = pendingBrowserHandoffs.get(handoffId);
  if (!entry) {
    return { status: "not_found" };
  }
  if (entry.expiresAt <= now) {
    pendingBrowserHandoffs.delete(handoffId);
    consumedBrowserHandoffIds.add(handoffId);
    return { status: "expired", handoff: entry };
  }
  pendingBrowserHandoffs.delete(handoffId);
  consumedBrowserHandoffIds.add(handoffId);
  entry.status = "resumed";
  return { status: "resumed", handoff: entry };
}

export function clearPendingBrowserHandoffsForThread(threadId: string): void {
  for (const [id, entry] of pendingBrowserHandoffs.entries()) {
    if (entry.threadId === threadId) {
      pendingBrowserHandoffs.delete(id);
    }
  }
}

export function seedThreadBrowserDomains(threadId: string, domains: Iterable<string>): string[] {
  const key = (threadId || "general").trim() || "general";
  let set = threadBrowserAllowedDomains.get(key);
  if (!set) {
    set = new Set<string>();
    threadBrowserAllowedDomains.set(key, set);
  }
  for (const raw of domains) {
    const host = getRegistrableDomain(String(raw)) || normalizeDomainHost(String(raw));
    if (host) set.add(host);
  }
  return Array.from(set);
}

export function grantThreadBrowserDomain(threadId: string, domainOrUrl: string): string[] {
  return seedThreadBrowserDomains(threadId, [domainOrUrl]);
}

export function getThreadBrowserDomains(threadId: string): string[] {
  const key = (threadId || "general").trim() || "general";
  const set = threadBrowserAllowedDomains.get(key);
  return set ? Array.from(set) : [];
}

export function clearThreadBrowserDomains(threadId: string): void {
  const key = (threadId || "general").trim() || "general";
  threadBrowserAllowedDomains.delete(key);
}

/**
 * Clears all in-memory host state (domain allowlist, pending approvals, pending
 * browser handoffs, and turn taint grants) associated with a thread.
 */
export function clearThreadHostState(threadId: string): void {
  const key = (threadId || "").trim();
  if (!key) return;
  threadBrowserAllowedDomains.delete(key);
  turnTaintGrants.delete(key);
  for (const [id, approval] of pendingApprovals.entries()) {
    if (approval.threadId === key || approval.ownerKey === key) {
      pendingApprovals.delete(id);
    }
  }
  for (const [id, handoff] of pendingBrowserHandoffs.entries()) {
    if (handoff.threadId === key || handoff.ownerKey === key) {
      pendingBrowserHandoffs.delete(id);
    }
  }
}

export function getPendingApprovals(
  threadId?: string,
  now: number = Date.now()
): HostApprovalRequest[] {
  // Purge any expired records
  for (const [id, req] of pendingApprovals.entries()) {
    if (req.expiresAt <= now) {
      pendingApprovals.delete(id);
      consumedApprovalIds.add(id);
    }
  }

  const all = Array.from(pendingApprovals.values());
  if (threadId) {
    return all.filter((a) => a.threadId === threadId && a.status === "pending");
  }
  return all.filter((a) => a.status === "pending");
}

export interface CreatePendingApprovalMetadata {
  category?: BrowserActionRiskCategory | string;
  targetDomain?: string;
  targetUrl?: string;
  elementRef?: string;
  elementName?: string;
  formSummary?: BrowserFormFieldSummary[];
  webContentTainted?: boolean;
  taintClass?: string;
  taintRememberable?: boolean;
  browserPolicy?: BrowserPolicyPayload;
  ownerKey?: string;
}

function canonicalizeApprovalArgs(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeApprovalArgs);
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalizeApprovalArgs(record[key]);
    }
    return sorted;
  }
  return value;
}

function hashApprovalArgs(args: Record<string, unknown>): string {
  const canonical = JSON.stringify(canonicalizeApprovalArgs(args || {}));
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function computeApprovalCoalesceKey(
  threadId: string,
  tool: string,
  args: Record<string, unknown>,
  argsHash: string,
  metadata?: CreatePendingApprovalMetadata
): string {
  const threadKey = (threadId || "general").trim() || "general";
  if (metadata?.category === "cross_domain_navigation") {
    const rawTarget =
      metadata.targetDomain ||
      (typeof metadata.targetUrl === "string" ? metadata.targetUrl : "") ||
      (typeof args?.url === "string" ? args.url : "");
    const domainKey =
      getRegistrableDomain(rawTarget) || normalizeDomainHost(rawTarget) || "unknown";
    return `${threadKey}::cross_domain_navigation::${domainKey}`;
  }
  if (
    metadata?.category === "cross_lane_taint" &&
    metadata.taintRememberable === true &&
    metadata.taintClass
  ) {
    return `${threadKey}::cross_lane_taint::${metadata.taintClass}`;
  }
  if (metadata?.category === "local_host") {
    const rawTarget =
      metadata.targetDomain ||
      (typeof metadata.targetUrl === "string" ? metadata.targetUrl : "") ||
      (typeof args?.url === "string" ? args.url : "");
    const domainKey = normalizeDomainHost(rawTarget) || "unknown";
    return `${threadKey}::local_host::${domainKey}`;
  }
  const categoryKey = metadata?.category || "tool";
  return `${threadKey}::${categoryKey}::${tool}::${argsHash}`;
}

export function createPendingApproval(
  threadId: string,
  tool: string,
  args: Record<string, unknown>,
  riskReason: string,
  now: number = Date.now(),
  metadata?: CreatePendingApprovalMetadata
): HostApprovalRequest {
  const argsHash = hashApprovalArgs(args);
  const coalesceKey = computeApprovalCoalesceKey(threadId, tool, args, argsHash, metadata);

  // Dedupe / coalesce simultaneous pending approvals per (thread, decision/domain).
  for (const existing of pendingApprovals.values()) {
    if (
      existing.status === "pending" &&
      existing.coalesceKey === coalesceKey &&
      existing.expiresAt > now
    ) {
      existing.expiresAt = Math.max(existing.expiresAt, now + 10 * 60 * 1000);
      existing.coalescedCount = (existing.coalescedCount ?? 1) + 1;
      if (!existing.coalescedActions) {
        existing.coalescedActions = [
          {
            tool: existing.tool,
            args: existing.args,
            riskReason: existing.riskReason,
            targetDomain: existing.targetDomain,
            targetUrl: existing.targetUrl,
            elementRef: existing.elementRef,
            elementName: existing.elementName,
            argsHash: hashApprovalArgs(existing.args),
          },
        ];
      }
      const alreadyTracked = existing.coalescedActions.some(
        (item) => item.tool === tool && item.argsHash === argsHash
      );
      if (!alreadyTracked && existing.coalescedActions.length < 25) {
        existing.coalescedActions.push({
          tool,
          args,
          riskReason,
          targetDomain: metadata?.targetDomain,
          targetUrl: metadata?.targetUrl,
          elementRef: metadata?.elementRef,
          elementName: metadata?.elementName,
          argsHash,
        });
      }
      return existing;
    }
  }

  const id = `approval-${crypto.randomUUID()}`;
  const approval: HostApprovalRequest = {
    id,
    threadId,
    tool,
    args,
    riskReason,
    status: "pending",
    createdAt: now,
    expiresAt: now + 10 * 60 * 1000, // 10 minutes
    coalesceKey,
    coalescedCount: 1,
    coalescedActions: [
      {
        tool,
        args,
        riskReason,
        targetDomain: metadata?.targetDomain,
        targetUrl: metadata?.targetUrl,
        elementRef: metadata?.elementRef,
        elementName: metadata?.elementName,
        argsHash,
      },
    ],
    ...(metadata?.category ? { category: metadata.category } : {}),
    ...(metadata?.targetDomain ? { targetDomain: metadata.targetDomain } : {}),
    ...(metadata?.targetUrl ? { targetUrl: metadata.targetUrl } : {}),
    ...(metadata?.elementRef ? { elementRef: metadata.elementRef } : {}),
    ...(metadata?.elementName ? { elementName: metadata.elementName } : {}),
    ...(metadata?.formSummary ? { formSummary: metadata.formSummary } : {}),
    ...(metadata?.webContentTainted !== undefined
      ? { webContentTainted: metadata.webContentTainted }
      : {}),
    ...(metadata?.taintClass ? { taintClass: metadata.taintClass } : {}),
    ...(metadata?.taintRememberable !== undefined
      ? { taintRememberable: metadata.taintRememberable }
      : {}),
    ...(metadata?.browserPolicy ? { browserPolicy: metadata.browserPolicy } : {}),
    ...(metadata?.ownerKey ? { ownerKey: metadata.ownerKey } : {}),
  };
  pendingApprovals.set(id, approval);
  void publishPushEvent({
    type: "approval",
    threadId: approval.threadId,
    approvalId: approval.id,
    title: `Approval: ${approval.tool}`,
    body: approval.riskReason || "Awaiting decision in Operator",
    status: "pending",
  }).catch(() => {});
  return approval;
}

export function dismissCoalescedDomainApprovals(threadId: string, domainOrUrl: string): number {
  const targetRegistrable = getRegistrableDomain(domainOrUrl) || normalizeDomainHost(domainOrUrl);
  if (!targetRegistrable) return 0;
  let dismissed = 0;
  for (const [id, entry] of pendingApprovals.entries()) {
    if (entry.threadId !== threadId || entry.category !== "cross_domain_navigation") continue;
    const raw =
      entry.targetDomain ||
      entry.targetUrl ||
      (typeof entry.args?.url === "string" ? entry.args.url : "");
    const entryRegistrable = getRegistrableDomain(raw) || normalizeDomainHost(raw);
    if (
      entryRegistrable === targetRegistrable ||
      (raw && isDomainAllowed(raw, [targetRegistrable]))
    ) {
      pendingApprovals.delete(id);
      consumedApprovalIds.add(id);
      dismissed += 1;
    }
  }
  return dismissed;
}

export type ConsumeApprovalResult =
  | { status: "not_found" }
  | { status: "conflict" }
  | { status: "expired"; approval: HostApprovalRequest }
  | { status: "approved" | "rejected"; approval: HostApprovalRequest };

export function consumePendingApproval(
  id: string,
  decision: "approved" | "rejected",
  now: number = Date.now()
): ConsumeApprovalResult {
  if (consumedApprovalIds.has(id)) {
    return { status: "conflict" };
  }

  const entry = pendingApprovals.get(id);
  if (!entry) {
    return { status: "not_found" };
  }

  if (entry.expiresAt <= now) {
    pendingApprovals.delete(id);
    consumedApprovalIds.add(id);
    return { status: "expired", approval: entry };
  }

  pendingApprovals.delete(id);
  consumedApprovalIds.add(id);
  entry.status = decision;
  return { status: decision, approval: entry };
}

export function resolvePendingApproval(
  approvalId: string,
  action: "approved" | "rejected"
): HostApprovalRequest | null {
  const res = consumePendingApproval(approvalId, action);
  if (res.status === "approved" || res.status === "rejected") {
    return res.approval;
  }
  return null;
}

export function recordContinuationEntry(
  entry: Omit<HostContinuationEntry, "createdAt" | "expiresAt">,
  now: number = Date.now()
): HostContinuationEntry {
  const continuation: HostContinuationEntry = {
    ...entry,
    createdAt: now,
    expiresAt: now + 5 * 60 * 1000, // 5 minutes
  };
  continuationBuffer.set(entry.approvalId, continuation);
  return continuation;
}

export function consumeContinuationEntry(
  approvalId: string,
  threadId: string,
  now: number = Date.now()
):
  | { ok: true; entry: HostContinuationEntry }
  | { ok: false; reason: "not_found" | "expired" | "thread_mismatch" } {
  const entry = continuationBuffer.get(approvalId);
  if (!entry) {
    return { ok: false, reason: "not_found" };
  }

  if (entry.expiresAt <= now) {
    continuationBuffer.delete(approvalId);
    return { ok: false, reason: "expired" };
  }

  if (entry.threadId !== threadId) {
    return { ok: false, reason: "thread_mismatch" };
  }

  continuationBuffer.delete(approvalId);
  return { ok: true, entry };
}

export {
  stripQuotedStrings,
  DESTRUCTIVE_POWERSHELL_PATTERNS,
  isDestructiveHostAction,
  classifyPowerShellForTaint,
  classifyHostActionForTaint,
  checkBrowserProfilePathDenylist,
  isDeniedBrowserProfilePath,
  isDeniedBrowserProfileCommand,
  BROWSER_PROFILE_PATH_DENIED_CODE,
  type DestructiveCheckResult,
  type HostTaintClass,
  type HostTaintClassification,
  type BrowserProfileDenylistResult,
} from "../../host-bridge/classifier";

export {
  classifyBrowserAction,
  extractDomainsFromPrompt,
  getRegistrableDomain,
  isDomainAllowed,
  isTaintEscalatedHostTool,
  normalizeDomainHost,
  type BrowserActionRiskCategory,
  type BrowserClassificationContext,
  type BrowserClassificationResult,
  type BrowserElementMetadata,
  type BrowserFormFieldSummary,
};

export function getHostRunnerBaseUrl(): string {
  return process.env.HOST_RUNNER_URL || "http://127.0.0.1:8765";
}

export const HOST_RUNNER_BASE_URL = process.env.HOST_RUNNER_URL || "http://127.0.0.1:8765";

export async function checkHostRunnerHealth(): Promise<boolean> {
  try {
    const res = await fetch(`${getHostRunnerBaseUrl()}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) {
      return false;
    }
    const data = await res.json();
    return data?.status === "ok";
  } catch {
    return false;
  }
}

export type HostRunnerState = "DISABLED" | "READY" | "UNAVAILABLE" | "MISMATCH";

export interface HostStatusResponse {
  hostAccess: boolean;
  runnerState: HostRunnerState;
  runnerAvailable: boolean; // boolean backwards compatibility: runnerState === "READY"
  reason?: string;
  expectedSha?: string;
  actualSha?: string;
  expectedContractSha?: string;
  actualContractSha?: string;
  bridgeSourceDrift?: boolean;
  bridgeSourceWarning?: string;
  protocolVersion?: number;
}

export async function determineHostRunnerState(
  hostAccess: boolean,
  manifestOverride?: Partial<BridgeManifest>
): Promise<HostStatusResponse> {
  const manifest = manifestOverride ?? getBridgeManifest();
  const expectedContractSha =
    typeof manifest.protocolContractSha256 === "string" && manifest.protocolContractSha256.trim()
      ? manifest.protocolContractSha256
      : undefined;

  if (!hostAccess) {
    return {
      hostAccess: false,
      runnerState: "DISABLED",
      runnerAvailable: false,
      reason: "Host access is disabled for this thread",
      expectedSha: manifest.bridgeSourceSha256,
      expectedContractSha,
    };
  }

  let probe: {
    status?: string;
    protocolVersion?: number;
    protocolContractSha256?: string;
    bridgeSourceSha256?: string;
  } | null = null;

  try {
    const res = await fetch(`${getHostRunnerBaseUrl()}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(1500),
    });
    if (res.ok) {
      probe = await res.json();
    }
  } catch {}

  if (!probe || probe.status !== "ok") {
    return {
      hostAccess: true,
      runnerState: "UNAVAILABLE",
      runnerAvailable: false,
      reason: "Host runner daemon not responding on port 8765",
      expectedSha: manifest.bridgeSourceSha256,
      expectedContractSha,
    };
  }

  const actualContractSha =
    typeof probe.protocolContractSha256 === "string" && probe.protocolContractSha256.trim()
      ? probe.protocolContractSha256
      : undefined;

  // Gate compatibility strictly on protocolVersion and protocolContractSha256.
  // If either side lacks protocolContractSha256 (old daemon or old manifest), fail closed.
  // bridgeSourceSha256 is preserved as informational diagnostics only and does not gate.
  if (
    probe.protocolVersion !== PROTOCOL_VERSION ||
    !expectedContractSha ||
    !actualContractSha ||
    actualContractSha !== expectedContractSha
  ) {
    return {
      hostAccess: true,
      runnerState: "MISMATCH",
      runnerAvailable: false,
      reason: "Host runner daemon version/digest mismatch. Run AI-ON.ps1 to update.",
      expectedSha: manifest.bridgeSourceSha256,
      actualSha: probe.bridgeSourceSha256,
      expectedContractSha,
      actualContractSha,
      protocolVersion: probe.protocolVersion,
    };
  }

  const bridgeSourceDrift = Boolean(
    manifest.bridgeSourceSha256 &&
    probe.bridgeSourceSha256 &&
    manifest.bridgeSourceSha256 !== probe.bridgeSourceSha256
  );
  const bridgeSourceWarning = bridgeSourceDrift
    ? `Host runner source digest drift detected (expected ${manifest.bridgeSourceSha256?.slice(0, 12)}, got ${probe.bridgeSourceSha256?.slice(0, 12)}). Rebuild and restart host-runner.exe to pick up latest host-bridge fixes.`
    : undefined;
  if (bridgeSourceWarning) {
    console.warn(`[hostMode] ${bridgeSourceWarning}`);
  }

  return {
    hostAccess: true,
    runnerState: "READY",
    runnerAvailable: true,
    expectedSha: manifest.bridgeSourceSha256,
    actualSha: probe.bridgeSourceSha256,
    expectedContractSha,
    actualContractSha,
    bridgeSourceDrift,
    ...(bridgeSourceWarning ? { bridgeSourceWarning } : {}),
    protocolVersion: probe.protocolVersion,
  };
}

export function shouldAdvertiseHostTools(
  hostAccess: boolean,
  runnerHealthy: boolean | HostRunnerState
): boolean {
  if (hostAccess !== true) return false;
  if (runnerHealthy === true || runnerHealthy === "READY") return true;
  return false;
}

export function getHostStateDirective(state: HostRunnerState, reason?: string): string {
  switch (state) {
    case "DISABLED":
      return (
        "[HOST ACCESS: DISABLED]\n" +
        "Host access is turned off for this thread by user settings. Host tools are disabled.\n" +
        "If the user asks you to inspect, run commands, or interact with their host Windows PC, inform them that host access is currently disabled for this thread and explain that they can enable it via the 'Host' toggle in the chat header."
      );
    case "UNAVAILABLE":
      return (
        `[HOST ACCESS: UNAVAILABLE]\n` +
        `Host access is enabled for this thread, but the host runner daemon is offline or unreachable (${reason || "Host runner daemon not responding on port 8765"}).\n` +
        `Host tools are withheld. You must honestly inform the user that the host daemon is offline and suggest running 'AI-ON.ps1' on their Windows machine to start the runner daemon. You must NEVER pretend to run host commands or fabricate host execution results.`
      );
    case "MISMATCH":
      return (
        `[HOST ACCESS: MISMATCH]\n` +
        `Host access is enabled for this thread, but the host runner daemon has a version or provenance digest mismatch (${reason || "version/digest mismatch"}).\n` +
        `Host tools are withheld for security. You must honestly inform the user that an update is required and suggest running 'AI-ON.ps1' on their Windows machine to rebuild and synchronize the host runner daemon.`
      );
    case "READY":
      return (
        "[HOST ACCESS: READY]\n" +
        "Host access is enabled and the host runner daemon is verified ready.\n" +
        "You have access to host tools (PowerShell execution, file read/write, directory listing, path deletion). Destructive actions (such as file deletion, system modifications, or high-risk commands) require explicit user approval. Always report host execution results honestly and accurately."
      );
  }
}

export function generateHostFileDiff(
  tool: string,
  args: Record<string, unknown> | undefined | null,
  result: unknown
): TurnFileDiff | null {
  const resObj =
    result && typeof result === "object"
      ? (result as { preImageExists?: boolean; preImageContent?: string })
      : null;
  if (
    (tool === "host_write_file" || tool === "host_replace_string") &&
    resObj &&
    resObj.preImageExists &&
    typeof resObj.preImageContent === "string" &&
    typeof args?.path === "string" &&
    args.path
  ) {
    let afterContent: string | null = null;
    if (tool === "host_write_file") {
      afterContent = typeof args.content === "string" ? args.content : null;
    } else if (tool === "host_replace_string") {
      if (
        typeof args.oldString === "string" &&
        args.oldString.length > 0 &&
        typeof args.newString === "string"
      ) {
        // Mirror the bridge core's literal semantics: no $-pattern
        // substitution, and replaceAll replaces every occurrence.
        if (args.replaceAll === true) {
          afterContent = resObj.preImageContent.split(args.oldString).join(args.newString);
        } else {
          const idx = resObj.preImageContent.indexOf(args.oldString);
          afterContent =
            idx === -1
              ? null
              : resObj.preImageContent.slice(0, idx) +
                args.newString +
                resObj.preImageContent.slice(idx + args.oldString.length);
        }
      } else if (typeof args.newString === "string") {
        afterContent = args.newString;
      }
    }

    if (afterContent !== null && afterContent !== resObj.preImageContent) {
      return computeUnifiedFileDiff(args.path, resObj.preImageContent, afterContent);
    }
  }
  return null;
}

import { lintHostCommand } from "./commandDialectGuard";

/** Default heartbeat cadence while a long-running host command executes (keeps turns well inside 600s stall window). */
export const HOST_TOOL_HEARTBEAT_INTERVAL_MS = 30_000;

export interface ExecuteHostToolOptions {
  /** Periodic liveness callback fired while the host command executes. */
  onHeartbeat?: (elapsedMs: number) => void;
  /** Override heartbeat cadence (defaults to HOST_TOOL_HEARTBEAT_INTERVAL_MS). */
  heartbeatIntervalMs?: number;
  /** Optional owner key (typically taskId) so /jobs/cancel-owner terminates in-flight sync commands. */
  ownerKey?: string;
  /** Optional abort signal from the owning executor loop. */
  signal?: AbortSignal;
  /** Optional per-session browser allowlist & audit metadata (never signed inside args). */
  browserPolicy?: BrowserPolicyPayload;
  /** True when untrusted web content was ingested earlier in the turn (escalates host mutations). */
  taintedByWebContent?: boolean;
}

export async function executeHostTool(
  tool: string,
  args: Record<string, unknown>,
  approvalId?: string,
  capability?: unknown,
  mergeGrant?: unknown,
  options?: ExecuteHostToolOptions
): Promise<{
  ok?: boolean;
  success?: boolean;
  error?: string;
  dialectGuard?: { ruleIds: string[]; traceNotes: string[] };
  [key: string]: unknown;
}> {
  // Hardcoded browser profile-path denylist (Rung 3): hard-blocked regardless of settings.
  const profileDenylist = checkBrowserProfilePathDenylist(tool, args);
  if (profileDenylist.denied) {
    return {
      ok: false,
      success: false,
      code: profileDenylist.code ?? BROWSER_PROFILE_PATH_DENIED_CODE,
      error: profileDenylist.reason || "Access to browser profile path is hard-blocked.",
    };
  }

  // Board #132: opt-in host file-folder restriction. Enforced ONLY when the
  // owner turned the Settings toggle ON; default OFF means no restriction.
  const currentHostSettings = getHostSettings();
  if (BROWSER_TOOL_NAMES.has(tool) && currentHostSettings.browserEnabled === false) {
    return {
      ok: false,
      success: false,
      code: "BROWSER_DISABLED",
      error: "Browser lane is disabled in Host Settings.",
    };
  }
  const restriction = evaluateFileRestriction(currentHostSettings, tool, args);
  if (!restriction.allowed) {
    return { ok: false, error: `Blocked by host file restriction: ${restriction.reason}` };
  }

  // Shared write-time gate (L1 protocol-leak + L2 extension-bound parser) before host disk writes
  if (
    tool === "host_write_file" &&
    typeof args?.path === "string" &&
    typeof args?.content === "string"
  ) {
    const gateCheck = validateFilePayload(args.path, args.content);
    if (!gateCheck.valid) {
      return {
        ok: false,
        success: false,
        bytesWritten: 0,
        writeGateLayer: gateCheck.layer,
        error: gateCheck.error || `Write gate rejected host_write_file for ${args.path}`,
      };
    }
  } else if (
    tool === "host_replace_string" &&
    typeof args?.path === "string" &&
    typeof args?.newString === "string"
  ) {
    const leakCheck = detectProtocolLeak(args.path, args.newString);
    if (!leakCheck.valid) {
      return {
        ok: false,
        success: false,
        bytesWritten: 0,
        writeGateLayer: leakCheck.layer,
        error: leakCheck.error || `Write gate rejected host_replace_string for ${args.path}`,
      };
    }
  }

  const secret = process.env.HOST_RUNNER_SHARED_SECRET || "";
  let timeoutMs = 30000;
  let timeoutSec = 240;
  let dialectGuard: { ruleIds: string[]; traceNotes: string[] } | undefined;
  if (tool === "host_run_powershell") {
    if (typeof args?.command === "string") {
      const lint = lintHostCommand(args.command);
      if (lint.rejected) {
        return {
          ok: false,
          error: `Command rejected by dialect guard (${lint.ruleIds.join(", ")}): ${lint.hint}`,
          dialectGuard: {
            ruleIds: lint.ruleIds,
            traceNotes: lint.traceNotes,
          },
        };
      }
      if (lint.rewritten) {
        args = { ...args, command: lint.command };
        dialectGuard = {
          ruleIds: lint.ruleIds,
          traceNotes: lint.traceNotes,
        };
      }
    }
    if (typeof args?.timeoutSeconds === "number" && !isNaN(args.timeoutSeconds)) {
      timeoutSec = Math.max(1, Math.min(600, Math.floor(args.timeoutSeconds)));
    }
    timeoutMs = (timeoutSec + 20) * 1000;
  } else if (BROWSER_TOOL_NAMES.has(tool)) {
    timeoutMs = 60_000;
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Host-Runner-Secret": secret,
  };
  if (approvalId) {
    // Bind the approval to this exact tool + payload (Board #131). The token
    // is minted from the shared secret over the final (post-dialect-guard)
    // args so the bridge can verify the payload was not altered in transit.
    // Single-use, TTL <= 5 minutes.
    if (secret) {
      headers["X-Host-Approval-Id"] = issueApprovalToken(secret, tool, args);
    } else {
      headers["X-Host-Approval-Id"] = approvalId;
    }
  }

  const execStartMs = Date.now();
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  if (options?.onHeartbeat) {
    const intervalMs = Math.max(10, options.heartbeatIntervalMs ?? HOST_TOOL_HEARTBEAT_INTERVAL_MS);
    heartbeatTimer = setInterval(() => {
      try {
        options.onHeartbeat?.(Date.now() - execStartMs);
      } catch {}
    }, intervalMs);
    if (typeof heartbeatTimer.unref === "function") {
      heartbeatTimer.unref();
    }
  }

  const trimmedOwnerKey =
    typeof options?.ownerKey === "string" && options.ownerKey.trim()
      ? options.ownerKey.trim()
      : undefined;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const fetchSignal = options?.signal
    ? AbortSignal.any([timeoutSignal, options.signal])
    : timeoutSignal;

  let res: Response;
  try {
    res = await fetch(`${getHostRunnerBaseUrl()}/execute`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        tool,
        args,
        capability,
        mergeGrant,
        ...(trimmedOwnerKey ? { ownerKey: trimmedOwnerKey } : {}),
        ...(options?.browserPolicy ? { browserPolicy: options.browserPolicy } : {}),
        ...(options?.taintedByWebContent === true ? { taintedByWebContent: true } : {}),
      }),
      signal: fetchSignal,
    });
  } catch (err: unknown) {
    if (options?.signal?.aborted) {
      if (trimmedOwnerKey) {
        void cancelHostBridgeOwnerJobs(trimmedOwnerKey);
      }
      return {
        ok: false,
        success: false,
        cancelled: true,
        exitCode: -1,
        error: "Host command cancelled (task aborted).",
      };
    }
    const errName = err instanceof Error ? err.name : "";
    if (errName === "TimeoutError" || errName === "AbortError") {
      return {
        ok: false,
        success: false,
        timedOut: true,
        timeoutSeconds: tool === "host_run_powershell" ? timeoutSec : Math.round(timeoutMs / 1000),
        exitCode: -1,
        error: `Host command timed out after ${tool === "host_run_powershell" ? timeoutSec : Math.round(timeoutMs / 1000)}s (client wait deadline reached).`,
      };
    }
    const msg = err instanceof Error ? err.message : undefined;
    throw new Error(`Host runner daemon disconnected mid-turn: ${msg || "connection error"}`);
  } finally {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
    }
  }

  if (!res.ok) {
    if (res.status === 403 && BROWSER_TOOL_NAMES.has(tool)) {
      const errBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return {
        ok: false,
        success: false,
        httpStatus: 403,
        approvalRequired: errBody.code !== "SENSITIVE_PATH_BLOCKED",
        error:
          typeof errBody.error === "string"
            ? errBody.error
            : `Host runner returned HTTP ${res.status}`,
        ...(typeof errBody.reason === "string" ? { reason: errBody.reason } : {}),
        ...(typeof errBody.code === "string" ? { code: errBody.code } : {}),
        ...(typeof errBody.category === "string" ? { category: errBody.category } : {}),
        ...(typeof errBody.targetDomain === "string" ? { targetDomain: errBody.targetDomain } : {}),
        ...(typeof errBody.targetUrl === "string" ? { targetUrl: errBody.targetUrl } : {}),
      };
    }
    throw new Error(`Host runner returned HTTP ${res.status}`);
  }

  const result = await res.json();
  if (dialectGuard) {
    return { ...result, dialectGuard };
  }
  return result;
}

export const HOST_TOOLS_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "host_run_powershell",
      description:
        "Execute a PowerShell command on the host Windows machine. Destructive commands require approval.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "The PowerShell command line to execute." },
          cwd: { type: "string", description: "Optional working directory on the host machine." },
          timeoutSeconds: {
            type: "number",
            description: "Optional execution timeout in seconds (1 to 600, default 240).",
          },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "host_read_file",
      description:
        "Read one file (via path) or many files/directories in a single call (via paths) on the host machine filesystem. Prefer paths when reading multiple files or a folder tree; directories expand recursively, skipping node_modules, .git, build outputs, and binaries.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              "Single absolute path on the host machine. Provide either path or paths, not both.",
          },
          paths: {
            type: "array",
            items: { type: "string" },
            description:
              "List of file or directory paths on the host machine to read in one call. Directories expand recursively, skipping node_modules, .git, build outputs, and binaries. Provide either path or paths, not both.",
          },
          start_line: { type: "number", description: "Optional start line (1-indexed)." },
          end_line: { type: "number", description: "Optional end line (1-indexed)." },
          offset: { type: "number", description: "Optional line offset." },
          limit: { type: "number", description: "Optional line count limit." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "host_read_image",
      description:
        "Read a PNG or JPEG image file from the Windows host machine and return it for visual inspection. Rejects oversized images (>4 MB, >4096px per side, or >8 MP) with an actionable error.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Absolute path to a .png, .jpg, or .jpeg file on the Windows host.",
          },
          cwd: {
            type: "string",
            description: "Optional working directory used to resolve a relative image path.",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "host_write_file",
      description: "Write content to a file on the host machine filesystem.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Absolute path on the host machine." },
          content: { type: "string", description: "Text content to write." },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "host_replace_string",
      description:
        "Replace an exact string in an existing file on the host machine. PREFERRED over host_write_file for editing existing files: it changes only the matched text and preserves the rest of the file byte-for-byte. oldString must match exactly once, or set replaceAll to replace every occurrence; it errors if oldString is not found or is ambiguous. Use host_write_file only to create new files or to rewrite a file in full.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Absolute path on the host machine." },
          oldString: {
            type: "string",
            description:
              "Exact text to replace, including whitespace. Include enough surrounding context that it matches exactly once.",
          },
          newString: {
            type: "string",
            description:
              "Replacement text, inserted literally. May be empty to delete the matched text.",
          },
          replaceAll: {
            type: "boolean",
            description:
              "Optional. Replace every occurrence instead of requiring exactly one match.",
          },
        },
        required: ["path", "oldString", "newString"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "host_list_dir",
      description: "List directory contents on the host machine filesystem.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory path on the host machine." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "host_delete_path",
      description:
        "Delete a file or directory on the host machine filesystem. Requires user approval.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to remove." },
          recursive: { type: "boolean", description: "Whether to recursively delete directories." },
        },
        required: ["path"],
      },
    },
  },
];

export const UNATTENDED_GIT_TOOLS_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "host_git_status",
      description:
        "Query repository git status, current branch, tracked dirty status, and untracked files.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "host_git_fetch",
      description: "Fetch all remote refs from origin without modifying the working tree.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "host_git_pull_ff",
      description:
        "Fast-forward pull of current branch from origin. Refuses if tracked tree is dirty or diverged.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "host_git_branch_create",
      description:
        "Create and switch to a new feature/* branch from a base ref (default origin/develop).",
      parameters: {
        type: "object",
        properties: {
          branch: { type: "string", description: "New branch name matching feature/*." },
          baseRef: { type: "string", description: "Base ref (default origin/develop)." },
        },
        required: ["branch"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "host_git_checkout",
      description: "Switch to an existing feature/* branch. Checkout of develop/main is forbidden.",
      parameters: {
        type: "object",
        properties: {
          branch: { type: "string", description: "Existing feature/* branch to check out." },
        },
        required: ["branch"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "host_git_add",
      description:
        "Stage exact relative file paths. Wildcards, flags, and runtime directories are forbidden.",
      parameters: {
        type: "object",
        properties: {
          paths: {
            type: "array",
            items: { type: "string" },
            description: "List of exact relative file paths to stage.",
          },
        },
        required: ["paths"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "host_git_commit",
      description: "Commit staged changes with a commit message.",
      parameters: {
        type: "object",
        properties: {
          message: { type: "string", description: "Non-empty commit message." },
        },
        required: ["message"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "host_git_push",
      description:
        "Push the granted feature branch to origin. Direct push to develop/main/master is forbidden.",
      parameters: {
        type: "object",
        properties: {
          branch: { type: "string", description: "Granted feature branch to push." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "host_git_pr_create",
      description: "Create a GitHub PR from the feature branch into develop via host gh CLI.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Pull request title." },
          body: { type: "string", description: "Pull request body." },
          base: {
            type: "string",
            description: "Target base branch (default develop; main forbidden).",
          },
          branch: { type: "string", description: "Source feature branch." },
        },
        required: ["title", "body"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "host_git_pr_status",
      description:
        "Check status, draft state, mergeability, and CI checks of a pull request via host gh CLI.",
      parameters: {
        type: "object",
        properties: {
          prNumber: { type: "number", description: "Pull request number." },
        },
        required: ["prNumber"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "host_git_pr_merge",
      description:
        "Merge a pull request under an explicit Part 1.5 merge grant. Enforces all CI checks green.",
      parameters: {
        type: "object",
        properties: {
          prNumber: { type: "number", description: "Pull request number to merge." },
          deleteSourceBranch: {
            type: "boolean",
            description: "Whether to delete remote branch after merge.",
          },
        },
        required: ["prNumber"],
      },
    },
  },
];

export const BROWSER_TOOLS_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "browser_navigate",
      description:
        "Open a public http:// or https:// URL in the isolated Chromium browser (dedicated automation profile or ephemeral per-session profile) and return a compact accessibility-tree snapshot with @eN element refs wrapped in <untrusted_web_content>.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Public http:// or https:// URL." },
          newTab: { type: "boolean", default: false },
          waitUntil: {
            type: "string",
            enum: ["domcontentloaded", "load"],
            default: "domcontentloaded",
          },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_snapshot",
      description:
        "Return current page metadata and accessibility tree with @e1..@eN refs wrapped in <untrusted_web_content>.",
      parameters: {
        type: "object",
        properties: {
          mode: {
            type: "string",
            enum: ["interactive", "full"],
            default: "interactive",
          },
          maxChars: {
            type: "integer",
            minimum: 1000,
            maximum: 16000,
            default: 12000,
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_act",
      description:
        "Interact with a page element by @eN ref (click, type, select, press, scroll, hover, check, upload). Always pass snapshotId from the latest snapshot. Form submits, purchases, deletions, uploads, and cross-domain jumps require owner approval; password/OTP/payment fields are hard-blocked (use browser_session handoff).",
      parameters: {
        type: "object",
        properties: {
          snapshotId: {
            type: "string",
            description: "snapshotId from the latest snapshot (prevents stale clicks).",
          },
          action: {
            type: "string",
            enum: ["click", "type", "select", "press", "scroll", "hover", "check", "upload"],
          },
          ref: {
            type: "string",
            description: "Element ref like @e12 (required except scroll/press).",
          },
          text: {
            type: "string",
            description: "Text for type or option value/label for select.",
          },
          key: {
            type: "string",
            description: "Key name for press (e.g. Enter, Escape, Tab).",
          },
          clearFirst: { type: "boolean", default: true },
          direction: { type: "string", enum: ["down", "up"], default: "down" },
          amount: { type: "integer", minimum: 100, maximum: 3000, default: 700 },
          filePath: {
            type: "string",
            description: "Absolute host file path for action='upload' (requires owner approval).",
          },
        },
        required: ["action"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_screenshot",
      description:
        "Capture the current browser viewport (or an element ref) as a JPEG screenshot for visual inspection.",
      parameters: {
        type: "object",
        properties: {
          ref: {
            type: "string",
            description: "Optional element ref like @e12 to crop screenshot to.",
          },
          fullPage: {
            type: "boolean",
            default: false,
            description: "Capped to <=4096px per side and <=8MP.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_tabs",
      description: "List, switch, close, or open tabs in the current ephemeral browser session.",
      parameters: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["list", "switch", "close", "new"] },
          tabId: { type: "string" },
          url: { type: "string" },
        },
        required: ["op"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_session",
      description:
        "Inspect browser session status, wait up to 15s for page text/settle, request owner handoff (for login/2FA/CAPTCHA/credentials), resume after handoff, or close the browser session.",
      parameters: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["status", "wait", "handoff", "resume", "close"] },
          waitMs: { type: "integer", minimum: 250, maximum: 15000 },
          waitForText: { type: "string" },
          reason: {
            type: "string",
            description: "Required for handoff: explain what the owner should do.",
          },
        },
        required: ["op"],
      },
    },
  },
];

export const HOST_TOOL_NAMES = new Set(HOST_TOOLS_DEFINITIONS.map((t) => t.function.name));

export const BROWSER_TOOL_NAMES = new Set(BROWSER_TOOLS_DEFINITIONS.map((t) => t.function.name));

export function shouldAdvertiseBrowserTools(
  hostAccess: boolean,
  runnerHealthy: boolean | HostRunnerState,
  browserEnabled: boolean = true
): boolean {
  if (browserEnabled === false) return false;
  return shouldAdvertiseHostTools(hostAccess, runnerHealthy);
}

/**
 * Owner-confirmed reset of the isolated dedicated automation browser profile
 * (%LOCALAPPDATA%\local-agentic-sandbox\browser-profiles\default) via host-runner.
 */
export async function resetDedicatedBrowserProfile(): Promise<{
  success: boolean;
  reset: boolean;
  existed?: boolean;
  profilePath?: string;
  error?: string;
}> {
  const secret = process.env.HOST_RUNNER_SHARED_SECRET || "";
  try {
    const res = await fetch(`${getHostRunnerBaseUrl()}/browser/profile/reset`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Host-Runner-Secret": secret,
      },
      body: JSON.stringify({ confirm: true }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      reset?: boolean;
      existed?: boolean;
      profilePath?: string;
      error?: string;
    };
    if (!res.ok) {
      return {
        success: false,
        reset: false,
        error: data.error || `Host runner returned HTTP ${res.status}`,
      };
    }
    return {
      success: Boolean(data.success),
      reset: Boolean(data.reset),
      existed: data.existed,
      profilePath: data.profilePath,
      ...(data.error ? { error: data.error } : {}),
    };
  } catch (err: unknown) {
    return {
      success: false,
      reset: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export const UNATTENDED_GIT_TOOL_NAMES = new Set(
  UNATTENDED_GIT_TOOLS_DEFINITIONS.map((t) => t.function.name)
);

export function shouldAdvertiseUnattendedGitTools(
  allowUnattendedHostGit: boolean,
  capability: { repo: string; branch: string } | null | undefined,
  runnerHealthy: boolean | HostRunnerState | undefined,
  isProhibitedContext: boolean
): boolean {
  if (isProhibitedContext) return false;
  if (allowUnattendedHostGit !== true) return false;
  if (!capability || !capability.repo || !capability.branch) return false;
  if (runnerHealthy === true || runnerHealthy === "READY") return true;
  return false;
}

/**
 * Best-effort cancellation of all in-flight host-bridge async jobs owned by ownerKey.
 * Uses a 5s timeout and never throws so watchdog/stop flows remain resilient.
 */
export async function cancelHostBridgeOwnerJobs(ownerKey: string): Promise<number> {
  const trimmed = ownerKey.trim();
  if (!trimmed) return 0;
  const secret = process.env.HOST_RUNNER_SHARED_SECRET || "";
  try {
    const res = await fetch(`${getHostRunnerBaseUrl()}/jobs/cancel-owner`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Host-Runner-Secret": secret,
      },
      body: JSON.stringify({ ownerKey: trimmed }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return 0;
    const data = (await res.json()) as { count?: number; cancelled?: unknown[] };
    if (typeof data.count === "number" && Number.isFinite(data.count)) {
      return Math.max(0, Math.floor(data.count));
    }
    return Array.isArray(data.cancelled) ? data.cancelled.length : 0;
  } catch {
    return 0;
  }
}

/**
 * Best-effort notification to host-runner Browser Live View state (approval gate badge
 * or credential privacy pause). Never throws so chat & approval flows stay resilient.
 */
export async function notifyBrowserLiveState(
  ownerKey: string,
  payload:
    | { action: "approval_state"; waitingApproval: boolean }
    | { action: "privacy"; paused: boolean; reason?: string }
): Promise<void> {
  const trimmed = ownerKey.trim();
  if (!trimmed) return;
  const secret = process.env.HOST_RUNNER_SHARED_SECRET || "";
  try {
    await fetch(`${getHostRunnerBaseUrl()}/browser/live/takeover`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Host-Runner-Secret": secret,
      },
      body: JSON.stringify({ ownerKey: trimmed, ...payload }),
      signal: AbortSignal.timeout(2_000),
    });
  } catch {}
}

/**
 * Best-effort request to host-runner to purge browser-ops.jsonl entries for a deleted thread.
 * Returns { ok: false, removed: 0 } if host-runner is unreachable or unconfigured.
 */
export async function purgeBrowserOpsLogsForThread(
  threadId: string
): Promise<{ ok: boolean; removed: number }> {
  const trimmed = (threadId || "").trim();
  if (!trimmed) return { ok: false, removed: 0 };
  const secret = process.env.HOST_RUNNER_SHARED_SECRET || "";
  if (!secret) return { ok: false, removed: 0 };
  try {
    const res = await fetch(
      `${getHostRunnerBaseUrl()}/browser-ops/logs?threadId=${encodeURIComponent(trimmed)}`,
      {
        method: "DELETE",
        headers: {
          "X-Host-Runner-Secret": secret,
        },
        signal: AbortSignal.timeout(3_000),
      }
    );
    if (!res.ok) return { ok: false, removed: 0 };
    const data = (await res.json().catch(() => ({}))) as { removed?: unknown };
    return {
      ok: true,
      removed: typeof data.removed === "number" ? data.removed : 0,
    };
  } catch {
    return { ok: false, removed: 0 };
  }
}
