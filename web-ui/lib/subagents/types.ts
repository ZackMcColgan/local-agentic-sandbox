/**
 * Core type definitions for Mode A: Overnight Builder & Subagents
 */

export type ToolchainType = "node:22" | "python:3.12" | "go" | "rust";

export type TaskScope = "SNIPPET" | "SCRIPT" | "PROJECT" | "HOST";

export type TaskComplexity = "SINGLE_ARTIFACT" | "SIMPLE_SCRIPT" | "PROJECT";

export interface AssertionContract {
  type: "file_exists" | "test_passes" | "output_contains" | "no_hardcoded_values";
  target: string;
  expected?: string;
  description: string;
}

export interface EvidenceItem {
  type: "diff" | "test" | "file";
  ref: string;
  excerpt: string;
}

export interface ContractAssertionResult {
  assertion: AssertionContract;
  passed: boolean;
  evidence: string;
}

export interface TestCounts {
  passed: number;
  failed: number;
}

export interface TestSnapshot {
  passCount: number;
  failCount: number;
  failingTests: string[];
  timestamp: string;
}

export interface RevertResult {
  reverted: boolean;
  filesReverted: string[];
  before: TestCounts;
  after: TestCounts;
  reason?: string;
  logMessage?: string;
}

export type MilestoneStatus = "pending" | "in_progress" | "completed" | "failed" | "rejected";

export interface AcceptanceCriterion {
  id: string;
  assertion: string;
  command?: string;
  fileMatch?: string;
  expectedExitCode?: number;
}

export interface Milestone {
  id: string;
  title: string;
  description: string;
  dependencies?: string[];
  acceptanceCriteria: AcceptanceCriterion[];
  assertions?: AssertionContract[];
  status: MilestoneStatus;
  builderIterations: number;
  criticRounds: number;
  criticNotes?: string[];
  forcedFlaw?: boolean;
  commitSha?: string;
  diff?: string;
  diffSummary?: string;
  modifiedFiles?: string[];
  testsPassed?: number;
  testsFailed?: number;
  testsRun?: number;
  testExitCode?: number | null;
  testFile?: string;
  plannedFiles?: string[];
  skipCriticOnValidSyntax?: boolean;
  taskComplexity?: TaskComplexity;
  startedAt?: string;
  completedAt?: string;
  bankedCommits?: BankCommitRecord[];
  lastBankedAt?: string;
  blockers?: Array<{ timestamp: string; reason: string }>;
  /**
   * Provenance: true when any output for this milestone came from the deterministic
   * FAST_GRAPH_TEST fallback instead of a real model. Never true in production.
   */
  synthetic?: boolean;
  /** Model that generated the builder output (absent when synthetic). */
  builderModel?: string;
  builderThinking?: string;
  criticScore?: number;
  criticVerdict?: "PASS" | "FAIL";
  criticCritique?: string;
  tokenThroughput?: { promptTokens?: number; completionTokens?: number; tokensPerSecond?: number };
  toolchain?: ToolchainType;
  lastError?: string;
  lastVerdict?: StructuredDiagnosticVerdict;
  /** Explicit justification recorded when a milestone finishes with no file diff. */
  noChangeReason?: string;
}

export interface AmbiguityFlag {
  id: string;
  milestoneId: string;
  question: string;
  judgmentCall: string;
  reasoning: string;
  revertAction: {
    type: "git_revert" | "re_plan";
    target: string;
  };
  reviewed: boolean;
}

import type { CompletionStamp, VerificationGap } from "../finishVerification";
import type { EvidenceArtifacts } from "../evidenceCompletion";
import type { BankCommitRecord, BuilderActivityHeartbeat } from "./builderActivity";
import type { ResumeStateCapsule } from "../threads/types";
import type { JobTokenRollup } from "../tokenEconomics";
import type { StructuredDiagnosticVerdict } from "./diagnosticVerdict";
import type { CircuitBreakerBlockerRecord } from "./circuitBreaker";

export interface CheckpointState {
  completionStamp?: CompletionStamp;
  verificationGaps?: VerificationGap[];
  checkpointId: string;
  taskId: string;
  milestoneId: string;
  milestoneIndex: number;
  gitHeadSha: string;
  completedMilestones: string[];
  serializedGraphState?: unknown;
  timestamp: string;
  recoveryAttempted: boolean;
}

export type TaskStatus =
  | "planning"
  | "queued"
  | "active"
  | "completed"
  | "needs-evidence"
  | "parked"
  | "blocked"
  | "failed"
  | "cancelled"
  | "stopped"
  | "paused"
  | "crashed";

export interface TaskJournalEntry {
  timestamp: string;
  role: string;
  action?: string;
  message: string;
  data?: unknown;
}

export interface TaskManifest {
  completionStamp?: CompletionStamp;
  verificationGaps?: VerificationGap[];
  taskId: string;
  threadId?: string;
  parentRunId?: string;
  goal: string;
  toolchain: ToolchainType;
  scope?: TaskScope;
  hostAccess?: boolean;
  isScheduled?: boolean;
  isSubagent?: boolean;
  evidenceRequired?: boolean;
  evidenceArtifacts?: EvidenceArtifacts;
  /** When true on HOST scope, finish requires a host_read_image inspection after the last host file edit. */
  visualVerificationRequired?: boolean;
  /** Optional explicit visual acceptance criteria declared for HOST tasks. */
  visualCriteria?: string[];
  complexity?: TaskComplexity;
  branchName: string;
  branch?: string;
  builderThinking?: string;
  pushStatus?: string;
  status: TaskStatus;
  milestones: Milestone[];
  currentMilestoneIndex: number;
  checkpoints: CheckpointState[];
  ambiguityFlags: AmbiguityFlag[];
  journal: TaskJournalEntry[];
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  parkedReason?: string;
  errorSummary?: string;
  deploymentUrl?: string;
  deploymentNamespace?: string;
  prUrl?: string;
  ciStatus?: {
    state: "running" | "passed" | "failed";
    actionsUrl?: string;
    failingStep?: string;
    summary?: string;
  };
  enableGitOps?: boolean;
  autoDeployOnGreen?: boolean;
  gatePassed?: boolean;
  gateOutput?: string;
  gitOpsBranchCreated?: boolean;
  testSummary?: {
    passed: number;
    failed: number;
    durationMs?: number;
  };
  projectId?: string;
  projectName?: string;
  projectRoot?: string;
  reviewUrl?: string;
  builderActivity?: BuilderActivityHeartbeat;
  resumeStateCapsule?: ResumeStateCapsule;
  tokenEconomics?: JobTokenRollup;
  roundPromptTokens?: number[];
  /** Persistent cumulative attempts per milestone (never reset across restarts/resumes). */
  milestone_attempts?: Record<string, number>;
  /** Persistent cumulative bank commits per milestone (never reset across restarts/resumes). */
  milestone_bank_commits?: Record<string, number>;
  /** Persistent cumulative task resume count across supervisor restarts and resumes. */
  task_resume_count?: number;
  /** Persistent ordered failure signatures per milestone for circuit breaker accounting. */
  milestone_failure_signatures?: Record<string, string[]>;
  /** Persistent set of files per milestone that have already used explicit rewrite_file(reason). */
  milestone_rewritten_files?: Record<string, string[]>;
  /** Hard-block flag set when the circuit breaker transitions the task to blocked. */
  autoResumeBlocked?: boolean;
  /** Structured evidence captured when the circuit breaker transitions the task to blocked. */
  blockedRecord?: CircuitBreakerBlockerRecord;
}

export interface MorningReport {
  taskId: string;
  goal: string;
  status: TaskStatus;
  branchName: string;
  startedAt: string;
  completedAt?: string;
  durationMinutes: number;
  milestonesSummary: Array<{
    id: string;
    title: string;
    status: MilestoneStatus;
    iterations: number;
    criticRounds: number;
  }>;
  testResults: {
    total: number;
    passed: number;
    failed: number;
  };
  commits: Array<{
    sha: string;
    message: string;
    timestamp: string;
  }>;
  ambiguityFlags: AmbiguityFlag[];
  parkedItems: string[];
  projectId?: string;
  projectName?: string;
  projectRoot?: string;
  reviewUrl?: string;
}

export type WorkerRole = "explorer" | "builder" | "critic" | "recorder";

export interface WorkerState {
  role: WorkerRole;
  status: "idle" | "running" | "completed" | "failed" | "cancelled";
  activeTool?: string;
  currentItem?: string;
  startedAt?: string;
  completedAt?: string;
}
