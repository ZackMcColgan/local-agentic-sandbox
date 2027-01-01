import fs from "fs";
import path from "path";
import { NextResponse } from "next/server";
import {
  ThreadStore,
  activeExecutionSet,
  Thread,
  resolveThreadsDir,
  isTemporaryThreadId,
} from "@/lib/threads/threadStore";
import { OvernightSupervisor } from "@/lib/subagents/supervisor";
import { TaskManifest, ToolchainType, TaskScope } from "@/lib/subagents/types";
import { DEFAULT_PRIMARY_MODEL } from "@/config/models";
import type { ChunkBudgetConfig } from "@/lib/jobChunking";
import { parseJsonBody } from "@/lib/apiJson";
import { getHostSettings } from "@/lib/hostSettings";
import { sanitizeEvidenceArtifacts } from "@/lib/evidenceCompletion";

const getThreadStore = () => new ThreadStore(resolveThreadsDir());
const getSupervisor = () => new OvernightSupervisor();

export async function GET(req: Request) {
  try {
    const threadStore = getThreadStore();
    const url = new URL(req.url);
    const full = url.searchParams.get("full") === "1";
    const q = url.searchParams.get("q")?.trim() || undefined;
    const threads = full
      ? await threadStore.listThreads()
      : await threadStore.listThreadSummaries(q);
    return NextResponse.json({ threads });
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  try {
    const parsed = await parseJsonBody(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const threadStore = getThreadStore();
    const supervisor = getSupervisor();

    // 1. Action: Launch engineering builder task inside a thread
    if (body.action === "launchTask" || body.action === "build") {
      const goal: string = body.goal || body.prompt;
      if (!goal || !goal.trim()) {
        return NextResponse.json({ error: "Goal is required" }, { status: 400 });
      }
      if (typeof body.threadId === "string" && isTemporaryThreadId(body.threadId)) {
        return NextResponse.json(
          { error: "Temporary chats cannot launch persistent builder tasks." },
          { status: 400 }
        );
      }

      const toolchain: ToolchainType = body.toolchain || "node:22";
      const requestedHostAccess = body.hostAccess === true;
      const existingThread = body.threadId ? await threadStore.getThread(body.threadId) : null;
      const isScheduledOrSubagent = Boolean(
        body.isScheduled ||
        body.isSubagent ||
        existingThread?.isScheduled ||
        existingThread?.isSubagent
      );

      if (requestedHostAccess) {
        if (isScheduledOrSubagent) {
          return NextResponse.json(
            { error: "Host access is denied for scheduled or subagent threads." },
            { status: 403 }
          );
        }
        const hostSettings = getHostSettings();
        if (!hostSettings.hostAccessEnabled) {
          return NextResponse.json(
            { error: "Host access is disabled in host settings." },
            { status: 403 }
          );
        }
      }

      const effectiveHostAccess = requestedHostAccess && !isScheduledOrSubagent;
      // Default-on: code tasks require completion evidence unless explicitly disabled.
      const evidenceRequired = body.evidenceRequired !== false;
      const evidenceArtifacts = sanitizeEvidenceArtifacts(body.evidenceArtifacts);
      const visualVerificationRequired = body.visualVerificationRequired === true;
      const visualCriteria = Array.isArray(body.visualCriteria)
        ? body.visualCriteria
            .filter(
              (item: unknown): item is string => typeof item === "string" && item.trim().length > 0
            )
            .map((item: string) => item.trim())
        : undefined;
      const scope: TaskScope = body.scope || (effectiveHostAccess ? "HOST" : "PROJECT");
      const taskId = `task-${Date.now()}`;
      const branchName = `feat/task-${taskId.replace(/^task-/, "").slice(0, 12)}`;
      const enableGitOps =
        scope === "HOST" ? body.enableGitOps === true : body.enableGitOps !== false;
      const autoDeployOnGreen = Boolean(body.autoDeployOnGreen);
      const effectiveModel = body.model || process.env.MODEL_NAME || DEFAULT_PRIMARY_MODEL;
      const chunkBudget: ChunkBudgetConfig | undefined =
        body.chunkBudget && typeof body.chunkBudget === "object"
          ? (body.chunkBudget as ChunkBudgetConfig)
          : typeof body.maxRounds === "number"
            ? { maxRounds: body.maxRounds }
            : undefined;

      // Persist-first launch: create active manifest before background direct execution runs
      const manifest: TaskManifest = {
        taskId,
        goal,
        branchName,
        branch: branchName,
        enableGitOps,
        autoDeployOnGreen,
        toolchain,
        scope,
        hostAccess: effectiveHostAccess,
        ...(body.isScheduled || existingThread?.isScheduled ? { isScheduled: true } : {}),
        ...(body.isSubagent || existingThread?.isSubagent ? { isSubagent: true } : {}),
        ...(evidenceRequired ? { evidenceRequired: true } : {}),
        ...(evidenceArtifacts ? { evidenceArtifacts } : {}),
        ...(visualVerificationRequired ? { visualVerificationRequired: true } : {}),
        ...(visualCriteria && visualCriteria.length > 0 ? { visualCriteria } : {}),
        status: "active",
        milestones: [],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [
          {
            timestamp: new Date().toISOString(),
            role: "supervisor",
            message: `Starting direct agent execution for goal: ${goal}`,
          },
        ],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      supervisor.saveCheckpoint(manifest);
      activeExecutionSet.add(taskId);

      // Create new durable thread or attach to existing
      let thread: Thread;
      if (body.threadId) {
        const existing = existingThread;
        if (existing) {
          thread = existing;
          thread.taskId = taskId;
          thread.scope = scope;
          thread.hostAccess = effectiveHostAccess;
          if (evidenceRequired) {
            thread.evidenceRequired = true;
          }
          if (evidenceArtifacts) {
            thread.evidenceArtifacts = evidenceArtifacts;
          }
          thread.status = "active";
          if (chunkBudget !== undefined) {
            thread.chunkBudget = chunkBudget;
          }
          const lastMsg = thread.messages[thread.messages.length - 1];
          const isDuplicate = lastMsg && lastMsg.role === "user" && lastMsg.content === goal;
          if (!isDuplicate) {
            thread.messages.push({
              id: `msg-${Date.now()}-u`,
              role: "user",
              content: goal,
              attachments: body.attachments,
              timestamp: new Date().toISOString(),
            });
            thread.messages.push({
              id: `msg-${Date.now()}-a`,
              role: "assistant",
              content: "Started autonomous engineering run.",
              taskId,
              timestamp: new Date().toISOString(),
            });
          } else {
            // Attach taskId to the last assistant message if present
            const lastAssistant = thread.messages
              .slice()
              .reverse()
              .find((m) => m.role === "assistant");
            if (lastAssistant) {
              lastAssistant.taskId = taskId;
            }
          }
          threadStore.saveThread(thread);
        } else {
          thread = threadStore.createThread({
            model: effectiveModel,
            reasoningEffort: body.reasoningEffort || "xhigh",
            initialPrompt: goal,
            attachments: body.attachments,
            taskId,
            scope,
            hostAccess: effectiveHostAccess,
            ...(evidenceRequired ? { evidenceRequired: true } : {}),
            ...(evidenceArtifacts ? { evidenceArtifacts } : {}),
            ...(body.isSubagent !== undefined ? { isSubagent: Boolean(body.isSubagent) } : {}),
            ...(body.isScheduled !== undefined ? { isScheduled: Boolean(body.isScheduled) } : {}),
            ...(chunkBudget !== undefined ? { chunkBudget } : {}),
          });
        }
      } else {
        thread = threadStore.createThread({
          model: effectiveModel,
          reasoningEffort: body.reasoningEffort || "xhigh",
          initialPrompt: goal,
          attachments: body.attachments,
          taskId,
          scope,
          hostAccess: effectiveHostAccess,
          ...(evidenceRequired ? { evidenceRequired: true } : {}),
          ...(evidenceArtifacts ? { evidenceArtifacts } : {}),
          ...(body.isSubagent !== undefined ? { isSubagent: Boolean(body.isSubagent) } : {}),
          ...(body.isScheduled !== undefined ? { isScheduled: Boolean(body.isScheduled) } : {}),
          ...(chunkBudget !== undefined ? { chunkBudget } : {}),
        });
        thread.messages.push({
          id: `msg-${Date.now()}-a`,
          role: "assistant",
          content: "Started autonomous engineering run.",
          taskId,
          timestamp: new Date().toISOString(),
        });
        threadStore.saveThread(thread);
      }

      const activeThreadId = thread.id;
      const manifestExt = manifest as TaskManifest & {
        threadId?: string;
        chunkBudget?: unknown;
      };
      manifestExt.threadId = activeThreadId;
      if (chunkBudget !== undefined) {
        manifestExt.chunkBudget = chunkBudget;
      }

      // Kick off direct execution — fire-and-forget so the API returns immediately.
      const runController = new AbortController();
      supervisor.setAbortController(taskId, runController);

      (async () => {
        console.log(`[threads] launching task ${taskId}, calling executeTaskWithRecovery`);
        try {
          const result = await supervisor.executeTaskWithRecovery(manifest, {
            model: effectiveModel,
            signal: runController.signal,
          });
          console.log(`[threads] task ${taskId} finished with status: ${result.status}`);

          if (result.status === "completed") {
            const currentThread = await threadStore.getThread(activeThreadId);
            if (currentThread) {
              // Task 3 (Sprint A2): Collect all modified deliverables across all completed milestones without hardcoded weather.svg fallback
              const allFiles = new Set<string>();
              for (const m of result.milestones || []) {
                if (m.plannedFiles && Array.isArray(m.plannedFiles)) {
                  for (const f of m.plannedFiles) {
                    if (f && typeof f === "string" && f.trim()) allFiles.add(f.trim());
                  }
                }
              }

              const repoCandidates = [
                (result as TaskManifest & { worktreePath?: string }).worktreePath,
                process.env.WORKSPACE_DIR,
                "/workspace",
                process.cwd(),
                path.resolve(process.cwd(), ".."),
              ].filter(Boolean) as string[];

              const deliverables: Array<{ file: string; content: string }> = [];

              for (const targetFile of allFiles) {
                let fileContent = "";
                for (const dir of repoCandidates) {
                  const fullP = path.resolve(dir, targetFile);
                  if (fs.existsSync(fullP)) {
                    try {
                      fileContent = fs.readFileSync(fullP, "utf8");
                      break;
                    } catch {}
                  }
                }
                deliverables.push({ file: targetFile, content: fileContent });
              }

              // Extract any thinking from the builder journal entries
              const builderReasoning = result.journal
                ?.filter((j) => j.role === "builder" && j.message?.startsWith("Builder reasoning:"))
                ?.map((j) => j.message.replace(/^Builder reasoning:\s*/, ""))
                ?.join("\n\n");

              let completionContent = "";
              if (deliverables.length === 0) {
                completionContent = "Task completed successfully!";
              } else if (deliverables.length === 1) {
                const d = deliverables[0];
                completionContent = `Task completed successfully! Here is the generated \`${d.file}\`:\n\n`;
                if (d.content.trim()) {
                  const isSvg = d.file.endsWith(".svg") || d.content.includes("<svg");
                  const fenceLang = isSvg ? "xml" : path.extname(d.file).replace(".", "") || "text";
                  completionContent += `\`\`\`${fenceLang}\n${d.content.trim()}\n\`\`\``;
                } else {
                  completionContent += `Deliverable committed as \`${d.file}\`.`;
                }
              } else {
                completionContent = `Task completed successfully! Generated ${deliverables.length} deliverables:\n\n`;
                for (const d of deliverables) {
                  completionContent += `### \`${d.file}\`\n`;
                  if (d.content.trim()) {
                    const isSvg = d.file.endsWith(".svg") || d.content.includes("<svg");
                    const fenceLang = isSvg
                      ? "xml"
                      : path.extname(d.file).replace(".", "") || "text";
                    completionContent += `\`\`\`${fenceLang}\n${d.content.trim()}\n\`\`\`\n\n`;
                  } else {
                    completionContent += `Deliverable committed as \`${d.file}\`.\n\n`;
                  }
                }
              }

              currentThread.status = "completed";
              currentThread.messages.push({
                id: `msg-${Date.now()}-d`,
                role: "assistant",
                content: completionContent,
                thought:
                  builderReasoning ||
                  "Decomposed goal, verified syntax, and generated deliverable.",
                taskId,
                timestamp: new Date().toISOString(),
                ...(result.completionStamp ? { completionStamp: result.completionStamp } : {}),
                ...(Array.isArray(result.verificationGaps)
                  ? { verificationGaps: result.verificationGaps }
                  : {}),
              });
              threadStore.saveThread(currentThread);
            }
          } else {
            // Task ended in non-completed terminal state (failed, parked, cancelled)
            const currentThread = await threadStore.getThread(activeThreadId);
            if (currentThread) {
              currentThread.status =
                result.status === "blocked"
                  ? "blocked"
                  : result.status === "needs-evidence"
                    ? "needs-evidence"
                    : result.status === "failed" || (result.status as string) === "crashed"
                      ? "failed"
                      : result.status === "paused"
                        ? "paused"
                        : "stopped";
              if (result.status === "blocked") {
                currentThread.autoResumeBlocked = true;
                currentThread.needsAttention = true;
                currentThread.liveness = "settled";
              }
              if (result.status === "needs-evidence") {
                currentThread.needsAttention = true;
                currentThread.parkedReason = result.parkedReason;
                currentThread.liveness = "settled";
              }
              const lastJournalReason =
                Array.isArray(result.journal) && result.journal.length > 0
                  ? [...result.journal]
                      .reverse()
                      .find((j) => typeof j?.message === "string" && j.message.trim().length > 0)
                      ?.message
                  : undefined;
              const reason =
                result.errorSummary ||
                result.parkedReason ||
                lastJournalReason ||
                result.ambiguityFlags?.[0]?.question ||
                "Task did not reach completion.";
              currentThread.messages.push({
                id: `msg-${Date.now()}-term`,
                role: "assistant",
                content: `Task ${result.status}: ${reason}`,
                taskId,
                timestamp: new Date().toISOString(),
                ...(result.status === "needs-evidence"
                  ? { status: "needs-evidence" as const }
                  : {}),
                ...(result.completionStamp ? { completionStamp: result.completionStamp } : {}),
                ...(Array.isArray(result.verificationGaps)
                  ? { verificationGaps: result.verificationGaps }
                  : {}),
              });
              threadStore.saveThread(currentThread);
            }
          }
        } catch (err: unknown) {
          const errObj = err instanceof Error ? err : null;
          console.error(
            `[threads] task ${taskId} executeTaskWithRecovery threw:`,
            errObj?.stack || err
          );
          manifest.status = "failed";
          manifest.parkedReason = errObj?.message || String(err);
          manifest.journal.push({
            timestamp: new Date().toISOString(),
            role: "supervisor",
            message: `Fatal execution error: ${manifest.parkedReason}`,
          });
          supervisor.saveCheckpoint(manifest);
          const currentThread = await threadStore.getThread(activeThreadId);
          if (currentThread) {
            currentThread.status = "failed";
            currentThread.messages.push({
              id: `msg-${Date.now()}-err`,
              role: "assistant",
              content: `Task failed: ${manifest.parkedReason}`,
              taskId,
              timestamp: new Date().toISOString(),
            });
            threadStore.saveThread(currentThread);
          }
        } finally {
          activeExecutionSet.delete(taskId);
        }
      })().catch((err) => {
        console.error(`[threads] Task ${taskId} execution failed:`, err);
      });

      return NextResponse.json({ thread, task: manifest }, { status: 201 });
    }

    // 2. Action: Durably clear persisted messages on an existing thread
    if (body.action === "clearMessages") {
      const targetThreadId = typeof body.threadId === "string" ? body.threadId.trim() : "";
      if (!targetThreadId) {
        return NextResponse.json({ error: "threadId is required" }, { status: 400 });
      }
      const cleared = await threadStore.clearThreadMessages(targetThreadId);
      if (!cleared) {
        return NextResponse.json({ error: "Thread not found" }, { status: 404 });
      }
      return NextResponse.json({ thread: cleared }, { status: 200 });
    }

    // 3. Default: Create New Thread
    const thread = threadStore.createThread({
      title: body.title,
      model: body.model,
      reasoningEffort: body.reasoningEffort,
      initialPrompt: body.initialPrompt,
      attachments: body.attachments,
    });

    return NextResponse.json({ thread }, { status: 201 });
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
