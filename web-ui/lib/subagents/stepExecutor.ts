import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import type { Milestone, TaskScope } from "./types";
import type { GenerateFn } from "./llmClient";
import {
  WorkerPool,
  createBuilderWorker,
  createCriticWorker,
  getResolvedGitSha,
} from "./workerPool";
import { recordObservedPattern } from "./skillGate";
import { sumRoundPromptTokens } from "../tokenEconomics";
import { DEFAULT_PRIMARY_MODEL } from "../../config/models";
import { executeInSandboxTier } from "../sandbox/tierRunner";
import { formatTestFailureForBuilder } from "../ci/workerCiFeedback";
import {
  BUILDER_BANK_INTERVAL_MS,
  BankOrReportWatchdog,
  listUncommittedWorktreeFiles,
  type BuilderActivityPhase,
} from "./builderActivity";
export { BUILDER_BANK_INTERVAL_MS };

export interface StepExecutorResult {
  status: "completed" | "failed";
  gitSha?: string;
  diff?: string;
  builderIterations?: number;
  criticRounds?: number;
  builderModel?: string;
  targetFile?: string;
  modifiedFiles?: string[];
  deliverableContent?: string;
  thinking?: string;
  reason?: string;
  rounds?: number;
  promptTokens?: number;
  outputTokens?: number;
  roundPromptTokens?: number[];
}

export interface StepExecutorContext {
  repoRoot?: string;
  bankIntervalMs?: number;
  recordBank?: (info: {
    milestoneId: string;
    files: string[];
    commitSha: string;
    message: string;
  }) => void;
  recordBlocker?: (info: { milestoneId: string; reason: string }) => void;
  recordActivity?: (info: {
    milestoneId: string;
    phase: BuilderActivityPhase;
    activity: string;
    targetFile?: string;
    tool?: string;
  }) => void;
  getSteeringDirectives?: () => string[];
}

export type StepExecutor = (
  milestone: Milestone,
  attempt: number,
  context?: StepExecutorContext
) => Promise<StepExecutorResult>;

export interface ProductionStepExecutorOptions {
  workerPool?: WorkerPool;
  repoRoot?: string;
  model?: string;
  scope?: string;
  signal?: AbortSignal;
  bankIntervalMs?: number;
  onThinkingChunk?: (chunk: string, totalThinking: string) => void;
  onActivity?: (info: {
    milestoneId: string;
    phase: BuilderActivityPhase;
    activity: string;
    targetFile?: string;
    tool?: string;
  }) => void;
  onBankCommit?: (info: {
    milestoneId: string;
    files: string[];
    commitSha: string;
    message: string;
  }) => void;
  onBlocker?: (info: { milestoneId: string; reason: string }) => void;
  onNoBankInterval?: (info: {
    milestoneId: string;
    elapsedMs: number;
    intervalMs: number;
    noBankCount: number;
    uncommittedFiles: string[];
    steeringMessage: string;
  }) => void;
  testRunner?: (
    milestone: Milestone,
    targetFile: string,
    repoRoot: string
  ) => Promise<{
    exitCode: number | null;
    passed: number;
    failed: number;
    testsRun?: number;
    output: string;
  }>;
}

export interface MilestoneTestRunResult {
  passed: number;
  failed: number;
  testsRun: number;
  exitCode: number | null;
  output: string;
}

/**
 * Honest milestone acceptance criteria test runner.
 * If no command is defined on criteria, runs milestone.testFile.
 * If zero commands can be run, returns exitCode: null, testsRun: 0 (banning dishonest exitCode: 0 passes).
 */
export async function runMilestoneTestRunner(
  m: Milestone,
  workspaceDir?: string
): Promise<MilestoneTestRunResult> {
  const root = workspaceDir || process.cwd();
  let passed = 0;
  let failed = 0;
  let combinedOutput = "";
  let finalExitCode: number | null = 0;

  const criteriaWithCmd = (m.acceptanceCriteria || []).filter((c) =>
    Boolean(c.command && c.command.trim())
  );

  if (criteriaWithCmd.length === 0) {
    if (m.testFile) {
      const testCmd = `npx tsx --test ${m.testFile}`;
      try {
        const res = await executeInSandboxTier({
          tier: "build",
          command: testCmd,
          workspaceDir: root,
          toolchain: m.toolchain,
        });
        combinedOutput += `[${m.testFile}] $ ${testCmd}\n${res.stdout}\n${res.stderr}\n`;
        if (res.exitCode === 0) {
          passed++;
          finalExitCode = 0;
        } else {
          failed++;
          finalExitCode = res.exitCode || 1;
        }
      } catch (err: unknown) {
        failed++;
        finalExitCode = 1;
        combinedOutput += `[${m.testFile}] Error: ${err instanceof Error ? err.message : String(err)}\n`;
      }
      return {
        passed,
        failed,
        testsRun: passed + failed,
        exitCode: finalExitCode,
        output: combinedOutput.trim(),
      };
    }

    // No automated tests configured: honest null exitCode and 0 testsRun
    return {
      passed: 0,
      failed: 0,
      testsRun: 0,
      exitCode: null,
      output: "No automated test commands configured for this milestone.",
    };
  }

  for (const criterion of criteriaWithCmd) {
    if (!criterion.command) continue;
    try {
      const res = await executeInSandboxTier({
        tier: "build",
        command: criterion.command,
        workspaceDir: root,
        toolchain: m.toolchain,
      });
      combinedOutput += `[${criterion.id}] $ ${criterion.command}\n${res.stdout}\n${res.stderr}\n`;
      if (res.exitCode === (criterion.expectedExitCode ?? 0)) {
        passed++;
      } else {
        failed++;
        finalExitCode = res.exitCode || 1;
      }
    } catch (err: unknown) {
      failed++;
      finalExitCode = 1;
      combinedOutput += `[${criterion.id}] Error: ${err instanceof Error ? err.message : String(err)}\n`;
    }
  }

  return {
    passed,
    failed,
    testsRun: passed + failed,
    exitCode: finalExitCode,
    output: combinedOutput.trim(),
  };
}

/**
 * ARCHITECTURAL NOTE — Dual Execution Paths (Item 4 review, Oct 6 2026):
 * 1. createOvernightGraph(): The LangGraph StateGraph pipeline compiled with memory/file
 *    checkpointers, state transitions, and node reducers. Tested and verified in
 *    tests/langgraphSupervisorNodes.test.ts to preserve LangGraph engine conformance.
 * 2. createProductionStepExecutor(): The standalone step executor function used in production
 *    by POST /api/threads (and overnight scheduled runs) via executeTaskWithRecovery.
 * Both paths are intentionally preserved: unifying them in-place introduces regression risk
 * to either the LangGraph test contract or the live Next.js API thread dispatch loop.
 *
 * Constructs a production-grade stepExecutor that runs each milestone
 * through WorkerPool against swift-15-27b-mtp:
 * (builder generates -> critic reviews -> git commit).
 */
export function createProductionStepExecutor(
  options?: ProductionStepExecutorOptions
): StepExecutor {
  const modelToUse =
    options?.model || process.env.BUILDER_MODEL || process.env.MODEL_NAME || DEFAULT_PRIMARY_MODEL;
  const workerPool =
    options?.workerPool ||
    new WorkerPool({
      scope: options?.scope,
      modelRoster: {
        builder: modelToUse,
        critic: modelToUse,
        planner: modelToUse,
        explorer: modelToUse,
        recorder: modelToUse,
      },
    });
  const explicitRepoRoot = options?.repoRoot || process.env.WORKSPACE_DIR;
  const repoRoot =
    explicitRepoRoot ||
    (fs.existsSync("/workspace") && fs.existsSync(path.join("/workspace", ".git"))
      ? "/workspace"
      : fs.existsSync(path.join(process.cwd(), "deploy"))
        ? process.cwd()
        : path.resolve(process.cwd(), ".."));

  const effectiveScope = options?.scope || workerPool.scope;

  const stepExec: StepExecutor = async (
    milestone: Milestone,
    attempt: number,
    execCtx?: StepExecutorContext
  ): Promise<StepExecutorResult> => {
    const explicitActiveRepo = execCtx?.repoRoot || explicitRepoRoot;
    const activeRepoRoot = explicitActiveRepo || repoRoot;
    const effectiveBankIntervalMs =
      execCtx?.bankIntervalMs ?? options?.bankIntervalMs ?? BUILDER_BANK_INTERVAL_MS;
    const supervisorOwnsWatchdog = typeof execCtx?.getSteeringDirectives === "function";
    const localWatchdog = new BankOrReportWatchdog({
      milestoneId: milestone.id,
      intervalMs: effectiveBankIntervalMs,
    });

    const emitActivity = (
      phase: BuilderActivityPhase,
      activity: string,
      extra?: { targetFile?: string; tool?: string }
    ) => {
      const payload = {
        milestoneId: milestone.id,
        phase,
        activity,
        ...(extra?.targetFile ? { targetFile: extra.targetFile } : {}),
        ...(extra?.tool ? { tool: extra.tool } : {}),
      };
      execCtx?.recordActivity?.(payload);
      options?.onActivity?.(payload);
    };

    const emitBank = (files: string[], commitSha: string, message: string) => {
      const cleanFiles = files.filter((f) => Boolean(f && f.trim()));
      const ts = new Date().toISOString();
      localWatchdog.recordBank({ sha: commitSha, files: cleanFiles, message, timestamp: ts });
      const payload = { milestoneId: milestone.id, files: cleanFiles, commitSha, message };
      execCtx?.recordBank?.(payload);
      options?.onBankCommit?.(payload);
      emitActivity("banking", `Banked commit ${commitSha.slice(0, 7)} (${cleanFiles.join(", ")})`, {
        targetFile: cleanFiles[0],
        tool: "git_commit",
      });
    };

    const emitBlocker = (reason: string) => {
      const trimmed = reason.trim();
      if (!trimmed) return;
      localWatchdog.recordBlocker(trimmed);
      const payload = { milestoneId: milestone.id, reason: trimmed };
      execCtx?.recordBlocker?.(payload);
      options?.onBlocker?.(payload);
      emitActivity("blocked", `Blocker: ${trimmed.slice(0, 180)}`);
    };

    const canMutateGitRepo = (): boolean => {
      const isTestEnv = Boolean(
        process.env.NODE_TEST_CONTEXT ||
        process.env.FAST_GRAPH_TEST === "1" ||
        process.env.FORCE_MOCK === "1"
      );
      if (isTestEnv && !explicitActiveRepo) return false;
      return fs.existsSync(path.join(activeRepoRoot, ".git"));
    };

    const bankSingleFile = (targetFile: string, commitMsg: string): string | null => {
      if (!targetFile || !targetFile.trim() || !canMutateGitRepo()) return null;
      const fullPath = path.resolve(activeRepoRoot, targetFile);
      if (!fs.existsSync(fullPath)) return null;
      const gitEnv = {
        ...process.env,
        GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(activeRepoRoot)),
      };
      try {
        const porcelain = execFileSync("git", ["status", "--porcelain", "--", targetFile], {
          cwd: activeRepoRoot,
          env: gitEnv,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (!porcelain) {
          return null;
        }
        execFileSync("git", ["add", "--", targetFile], {
          cwd: activeRepoRoot,
          env: gitEnv,
          stdio: ["pipe", "pipe", "ignore"],
        });
        execFileSync("git", ["commit", "-m", commitMsg], {
          cwd: activeRepoRoot,
          env: gitEnv,
          stdio: ["pipe", "pipe", "ignore"],
        });
        const sha = getResolvedGitSha(activeRepoRoot);
        emitBank([targetFile], sha, commitMsg);
        return sha;
      } catch (err: unknown) {
        console.warn(
          `[executor] Intermediate git bank skipped for ${targetFile}:`,
          err instanceof Error ? err.message : err
        );
        return null;
      }
    };

    console.log(`[executor] step start milestone=${milestone.id} attempt=${attempt}`);
    try {
      const builderModel = workerPool.getModelForRole("builder") || modelToUse;
      const criticModel = workerPool.getModelForRole("critic") || modelToUse;

      const stepRoundPromptTokens: number[] = [];
      let stepOutputTokens = 0;
      let stepRounds = 0;
      const baseGenerate = workerPool.generate;
      const trackedGenerate: GenerateFn | undefined = baseGenerate
        ? async (req) => {
            const genRes = await baseGenerate(req);
            const pTokens =
              typeof genRes?.promptTokens === "number" &&
              Number.isFinite(genRes.promptTokens) &&
              genRes.promptTokens > 0
                ? genRes.promptTokens
                : typeof genRes?.prompt_eval_count === "number" &&
                    Number.isFinite(genRes.prompt_eval_count) &&
                    genRes.prompt_eval_count > 0
                  ? genRes.prompt_eval_count
                  : 0;
            const oTokens =
              typeof genRes?.outputTokens === "number" &&
              Number.isFinite(genRes.outputTokens) &&
              genRes.outputTokens > 0
                ? genRes.outputTokens
                : typeof genRes?.eval_count === "number" &&
                    Number.isFinite(genRes.eval_count) &&
                    genRes.eval_count > 0
                  ? genRes.eval_count
                  : 0;
            if (pTokens > 0 || oTokens > 0) {
              stepRounds += 1;
              if (pTokens > 0) stepRoundPromptTokens.push(pTokens);
              stepOutputTokens += oTokens;
            }
            return genRes;
          }
        : undefined;
      const buildUsageFields = () =>
        stepRounds > 0
          ? {
              rounds: stepRounds,
              promptTokens: sumRoundPromptTokens(stepRoundPromptTokens),
              outputTokens: stepOutputTokens,
              roundPromptTokens: [...stepRoundPromptTokens],
            }
          : {};

      const builder = createBuilderWorker({
        model: builderModel,
        generate: trackedGenerate,
        keepAlive: workerPool.keepAliveFor ? workerPool.keepAliveFor(builderModel) : "24h",
        scope: effectiveScope,
      });

      const critic = createCriticWorker({
        model: criticModel,
        generate: trackedGenerate,
        keepAlive: workerPool.keepAliveFor ? workerPool.keepAliveFor(criticModel) : "24h",
        scope: effectiveScope,
      });

      let currentDiff = "";
      let criticFeedback: string[] = [];
      let builderIterations = 0;
      let criticRounds = 0;
      let lastGitSha = "";
      let lastTargetFile = "";
      const allModifiedFiles = new Set<string>();
      const bankedThisMilestone = new Set<string>();

      const maxIterations = 5;

      for (let iter = 1; iter <= maxIterations; iter++) {
        builderIterations = iter;

        // Pull any pending supervisor/local no-bank steering directives into builder feedback
        const pendingDirectives = supervisorOwnsWatchdog
          ? (execCtx?.getSteeringDirectives?.() ?? [])
          : localWatchdog.consumeSteeringDirectives();
        for (const directive of pendingDirectives) {
          if (directive && !criticFeedback.includes(directive)) {
            criticFeedback.push(directive);
          }
        }

        // 1. Builder worker generates code
        console.log(`[executor] calling builder.executeMilestoneWork`);
        emitActivity("editing", `Builder iteration ${iter}/${maxIterations} on ${milestone.id}`);
        const builderStartTime = Date.now();
        const pollCadenceMs = Math.max(
          15,
          Math.min(Math.floor(effectiveBankIntervalMs / 2), 30_000)
        );
        const watchdogInterval = setInterval(() => {
          if (!supervisorOwnsWatchdog) {
            const uncommitted = listUncommittedWorktreeFiles(activeRepoRoot);
            const check = localWatchdog.check(Date.now(), uncommitted);
            if (check.lapsed && check.steeringMessage) {
              if (!criticFeedback.includes(check.steeringMessage)) {
                criticFeedback.push(check.steeringMessage);
              }
              options?.onNoBankInterval?.({
                milestoneId: milestone.id,
                elapsedMs: check.elapsedMs,
                intervalMs: check.intervalMs,
                noBankCount: check.noBankCount,
                uncommittedFiles: uncommitted,
                steeringMessage: check.steeringMessage,
              });
            }
          }
          const elapsedSec = Math.round((Date.now() - builderStartTime) / 1000);
          if (elapsedSec > 0 && elapsedSec % 60 === 0) {
            console.log(
              `[executor] still waiting on builder for milestone ${milestone.id}, ${elapsedSec}s elapsed`
            );
          }
        }, pollCadenceMs);
        if (typeof watchdogInterval.unref === "function") {
          watchdogInterval.unref();
        }

        let builderRes;
        try {
          builderRes = await workerPool.executeJob({
            role: "builder",
            taskId: milestone.id,
            abortSignal: options?.signal,
            taskFn: async (signal) => {
              return await builder.executeMilestoneWork(milestone, {
                repoRoot: activeRepoRoot,
                previousDiff: currentDiff,
                criticFeedback,
                iteration: iter,
                signal,
                onThinkingChunk: (chunk, totalThinking) => {
                  const snippet = totalThinking.trim().replace(/\r?\n/g, " ").slice(-160);
                  emitActivity(
                    "thinking",
                    snippet ? `Reasoning: ${snippet}` : `Reasoning on ${milestone.id}`
                  );
                  options?.onThinkingChunk?.(chunk, totalThinking);
                },
                onActivity: (act) => {
                  emitActivity(act.phase, act.activity, {
                    targetFile: act.targetFile,
                    tool: act.tool,
                  });
                },
                onFileWritten: (info) => {
                  allModifiedFiles.add(info.file);
                  const bankedSha = bankSingleFile(
                    info.file,
                    `wip(${milestone.id}): bank ${info.file} (${info.index + 1}/${info.total}, iter ${iter})`
                  );
                  if (bankedSha) {
                    lastGitSha = bankedSha;
                    bankedThisMilestone.add(info.file);
                  }
                },
              });
            },
          });
        } finally {
          clearInterval(watchdogInterval);
        }
        console.log(`[executor] builder returned, diff length=${builderRes.diff?.length}`);

        currentDiff = builderRes.diff;
        lastGitSha = builderRes.gitSha;
        lastTargetFile = builderRes.targetFile;
        const returnedFiles =
          Array.isArray(builderRes.modifiedFiles) && builderRes.modifiedFiles.length > 0
            ? builderRes.modifiedFiles
            : builderRes.targetFile
              ? [builderRes.targetFile]
              : [];
        for (const f of returnedFiles) {
          if (f && f.trim()) allModifiedFiles.add(f.trim());
        }

        if (builderRes.stuck) {
          const stuckReason =
            builderRes.feedback?.join("; ") ||
            (builderRes.errorSignature
              ? `Builder stuck on repeated error signature: ${builderRes.errorSignature}`
              : `Builder reported stuck on milestone ${milestone.id}`);
          emitBlocker(stuckReason);
          return {
            status: "failed",
            gitSha: builderRes.gitSha,
            diff: builderRes.diff,
            builderIterations,
            criticRounds,
            builderModel: builderRes.model || builderModel,
            reason: stuckReason,
          };
        }

        let testExitCode: number | null =
          milestone.testsFailed && milestone.testsFailed > 0 ? 1 : null;
        let testOutput = "";

        // Task 1 (Sprint A2): Default testRunner executes milestone.acceptanceCriteria commands in sandbox tier
        const effectiveTestRunner =
          options?.testRunner ||
          (async (m: Milestone, _targetFile?: string, rRoot?: string) => {
            return await runMilestoneTestRunner(m, rRoot || activeRepoRoot);
          });

        try {
          console.log(`[executor] running testRunner for milestone ${milestone.id}`);
          emitActivity("testing", `Running tests for ${milestone.id}`, {
            targetFile: lastTargetFile,
            tool: "testRunner",
          });
          const testRes = await effectiveTestRunner(milestone, lastTargetFile, activeRepoRoot);
          milestone.testsPassed = testRes.passed;
          milestone.testsFailed = testRes.failed;
          milestone.testsRun =
            (testRes as { testsRun?: number }).testsRun ?? testRes.passed + testRes.failed;
          milestone.testExitCode = testRes.exitCode;
          testExitCode = testRes.exitCode;
          testOutput = testRes.output;
          console.log(
            `[executor] testRunner result: exitCode=${testExitCode}, passed=${testRes.passed}, failed=${testRes.failed}, testsRun=${milestone.testsRun}`
          );
        } catch (tErr: unknown) {
          console.error(`[executor] testRunner error for milestone ${milestone.id}:`, tErr);
          testExitCode = 1;
          milestone.testsFailed = (milestone.testsFailed || 0) + 1;
          milestone.testExitCode = 1;
          emitBlocker(
            `Test runner error in ${milestone.id}: ${tErr instanceof Error ? tErr.message : String(tErr)}`
          );
        }

        // Task 2 (Sprint A2): When testExitCode !== 0 and testExitCode !== null, format failure via workerCiFeedback.ts and inject into milestone.lastError & criticFeedback
        if (testExitCode !== null && testExitCode !== 0) {
          const failingCmd =
            (milestone.acceptanceCriteria || []).find((c) => c.command)?.command ||
            (milestone.testFile ? `npx tsx --test ${milestone.testFile}` : "test");
          const formattedFailure = formatTestFailureForBuilder(
            failingCmd,
            testExitCode,
            testOutput
          );
          milestone.lastError = formattedFailure;
          emitBlocker(`Acceptance tests failed (${failingCmd}, exit ${testExitCode})`);
          if (!criticFeedback.includes(formattedFailure)) {
            criticFeedback.push(formattedFailure);
          }
        }

        // 2. Critic worker evaluates diff (Skip critic loop if milestone has skipCriticOnValidSyntax enabled and tests passed)
        let isApproved = false;
        if (
          milestone.skipCriticOnValidSyntax &&
          builderRes.targetFile &&
          !builderRes.stuck &&
          testExitCode === 0
        ) {
          console.log(
            `[executor] SINGLE_ARTIFACT valid deliverable produced (${builderRes.targetFile}) — skipping critic loop.`
          );
          isApproved = true;
        } else {
          criticRounds++;
          console.log(`[executor] calling critic.evaluate`);
          emitActivity("reviewing", `Critic reviewing ${milestone.id} (round ${criticRounds})`, {
            targetFile: lastTargetFile,
            tool: "critic",
          });
          const criticRes = await workerPool.executeJob({
            role: "critic",
            taskId: milestone.id,
            abortSignal: options?.signal,
            taskFn: async (signal) => {
              return await critic.evaluateMilestoneDiff(
                milestone,
                {
                  diff: builderRes.diff,
                  filesChanged: returnedFiles.length > 0 ? returnedFiles : undefined,
                  testExitCode: testExitCode ?? undefined,
                  testOutput,
                  noChangeReason: milestone.diffSummary,
                },
                { signal }
              );
            },
          });
          console.log(
            `[executor] critic verdict=${criticRes.verdict || (criticRes.approved ? "approved" : "needs_fix")}`
          );
          isApproved = criticRes.approved;
          if (!isApproved) {
            criticFeedback = criticRes.feedback || [];
            if (criticFeedback.length > 0) {
              emitBlocker(`Critic needs_fix (iter ${iter}): ${criticFeedback[0].slice(0, 180)}`);
            }
            // Bank intermediate progress per file when files exist on disk so work is never lost across retries
            for (const f of returnedFiles) {
              const bankedSha = bankSingleFile(
                f,
                `wip(${milestone.id}): bank ${f} (iteration ${iter})`
              );
              if (bankedSha) {
                lastGitSha = bankedSha;
                bankedThisMilestone.add(f);
              }
            }
          }
        }

        if (isApproved) {
          if (builderIterations >= 2) {
            try {
              recordObservedPattern(`milestone-${milestone.id}-multifix`, {
                title: `Fix pattern for ${milestone.title}`,
                solutionSummary: `Resolved after ${builderIterations} iterations: ${lastTargetFile}`,
              });
            } catch (pErr: unknown) {
              console.warn(
                `[executor] Failed to record observed pattern:`,
                pErr instanceof Error ? pErr.message : pErr
              );
            }
          }
          // Enforce commit scoping: stage ONLY builder's explicit target file(s).
          // If targetFile is missing/empty, do NOT commit - return status "failed". Never git add ".".
          if (!lastTargetFile || !lastTargetFile.trim()) {
            return {
              status: "failed",
              gitSha: lastGitSha,
              diff: currentDiff,
              builderIterations,
              criticRounds,
              builderModel: builderRes.model || builderModel,
              reason:
                "Commit scoping violation: Builder did not provide an explicit target file; refusing to stage working tree.",
            };
          }

          // 3. Stage and commit changes to git using safe argv arrays (immune to shell injection)
          const isTestEnv = Boolean(
            process.env.NODE_TEST_CONTEXT ||
            process.env.FAST_GRAPH_TEST === "1" ||
            process.env.FORCE_MOCK === "1"
          );
          if (isTestEnv && !explicitActiveRepo) {
            throw new Error(
              "Refusing to run git stage/commit in test context without an explicit isolated repoRoot or WORKSPACE_DIR."
            );
          }
          if (fs.existsSync(path.join(activeRepoRoot, ".git"))) {
            const filesToCommit = returnedFiles.length > 0 ? returnedFiles : [lastTargetFile];
            const commitMsg = `feat: complete milestone ${milestone.id} - ${milestone.title.slice(0, 50)}`;
            let committedOnApproval = false;
            for (const fileToCommit of filesToCommit) {
              const bankedSha = bankSingleFile(fileToCommit, commitMsg);
              if (bankedSha) {
                lastGitSha = bankedSha;
                bankedThisMilestone.add(fileToCommit);
                committedOnApproval = true;
              }
            }
            // If all files were already banked as WIP during the milestone, promote HEAD's
            // commit message cleanly to the conventional milestone completion subject.
            if (!committedOnApproval && bankedThisMilestone.size > 0 && canMutateGitRepo()) {
              const gitEnv = {
                ...process.env,
                GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(activeRepoRoot)),
              };
              try {
                const headSubject = execFileSync("git", ["log", "-n", "1", "--format=%s"], {
                  cwd: activeRepoRoot,
                  env: gitEnv,
                  encoding: "utf8",
                  stdio: ["ignore", "pipe", "ignore"],
                }).trim();
                if (headSubject.startsWith(`wip(${milestone.id}):`)) {
                  execFileSync("git", ["commit", "--amend", "-m", commitMsg], {
                    cwd: activeRepoRoot,
                    env: gitEnv,
                    stdio: ["pipe", "pipe", "ignore"],
                  });
                  lastGitSha = getResolvedGitSha(activeRepoRoot);
                }
              } catch {
                // Non-fatal: WIP banked commit remains intact on branch
              }
            }
          }

          let finalSha = lastGitSha;
          try {
            finalSha = getResolvedGitSha(activeRepoRoot);
          } catch (err: unknown) {
            console.error(
              `[supervisor] Failed to resolve git SHA for milestone ${milestone.id}:`,
              err instanceof Error ? err.message : err
            );
            finalSha = lastGitSha || "uncommitted";
          }

          return {
            status: "completed",
            gitSha: finalSha,
            diff: currentDiff,
            builderIterations,
            criticRounds,
            builderModel: builderRes.model || builderModel,
            targetFile: lastTargetFile,
            modifiedFiles: allModifiedFiles.size > 0 ? Array.from(allModifiedFiles) : undefined,
            deliverableContent: builderRes.rawContent,
            thinking: builderRes.thinking,
            ...buildUsageFields(),
          };
        }
      }

      return {
        status: "failed",
        gitSha: lastGitSha,
        diff: currentDiff,
        builderIterations,
        criticRounds,
        builderModel: builderModel,
        reason:
          !lastTargetFile || !lastTargetFile.trim()
            ? "Commit scoping violation: Builder did not provide an explicit target file."
            : "Critic did not approve milestone diff after maximum iterations.",
      };
    } catch (err: unknown) {
      console.error(
        `[executor] FATAL for milestone ${milestone.id}:`,
        err instanceof Error ? err.stack || err.message : err
      );
      throw err;
    }
  };
  (stepExec as typeof stepExec & { scope?: TaskScope }).scope = effectiveScope as
    TaskScope | undefined;
  return stepExec;
}
