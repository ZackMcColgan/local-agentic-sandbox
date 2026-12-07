import { NextResponse } from "next/server";
import { generatePlanSpec } from "@/lib/subagents/planner";
import {
  OvernightSupervisor,
  createProductionStepExecutor,
  cancelTask,
} from "@/lib/subagents/supervisor";
import { generateMorningReport, MorningReport } from "@/lib/subagents/morningReport";
import { TaskManifest, ToolchainType } from "@/lib/subagents/types";
import { activeExecutionSet, resolveThreadsDir, ThreadStore } from "@/lib/threads/threadStore";
import {
  getBuilderActivity,
  normalizeMilestoneProgressStates,
} from "@/lib/subagents/builderActivity";
import { unloadAllModels } from "@/lib/subagents/residency";
import { parseJsonBody } from "@/lib/apiJson";
import { buildJobTokenRollup, type JobTokenRollup } from "@/lib/tokenEconomics";

// In-memory task store & active cancellation tokens
const tasksRegistry = new Map<string, TaskManifest>();
const activeAbortControllers = new Map<string, AbortController>();
const supervisor = new OvernightSupervisor();

async function resolveTaskById(
  taskId: string | null | undefined
): Promise<TaskManifest | undefined> {
  if (!taskId) return undefined;
  let task = tasksRegistry.get(taskId);
  if (!task) {
    const diskTask = await supervisor.resumeTaskFromCheckpoint(taskId);
    if (diskTask) {
      task = diskTask;
      tasksRegistry.set(taskId, task);
    }
  }
  return task;
}

export async function POST(req: Request) {
  try {
    const parsed = await parseJsonBody(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;

    // 1. Action: Cancellation via POST
    if (body.action === "cancel") {
      const taskId = body.taskId;
      activeExecutionSet.delete(taskId);
      cancelTask(taskId);
      activeAbortControllers.delete(taskId);
      const task = await resolveTaskById(taskId);
      if (task) {
        supervisor.parkTask(task, "User cancelled task");
      }
      await unloadAllModels();
      return NextResponse.json({ status: "stopped", activeWorkers: 0 });
    }

    // 2. Action: Revert Ambiguity Flag
    if (body.action === "revert") {
      const { taskId, flagId } = body;
      const task = await resolveTaskById(taskId);
      if (task) {
        const flag = task.ambiguityFlags.find((f) => f.id === flagId);
        if (flag) {
          flag.reviewed = true;
          task.journal.push({
            timestamp: new Date().toISOString(),
            role: "supervisor",
            message: `Reverted judgment call for [${flag.id}]: ${flag.judgmentCall}`,
          });
          supervisor.saveCheckpoint(task);
          return NextResponse.json({ success: true, flag });
        }
      }
      return NextResponse.json({ error: "Task or flag not found" }, { status: 404 });
    }

    // 3. Action: Adjust Ambiguity Flag
    if (body.action === "adjust") {
      const { taskId, flagId, instruction } = body;
      const task = await resolveTaskById(taskId);
      if (task) {
        const flag = task.ambiguityFlags.find((f) => f.id === flagId);
        if (flag) {
          flag.reviewed = true;
          task.journal.push({
            timestamp: new Date().toISOString(),
            role: "supervisor",
            message: `User guidance applied to [${flag.id}]: "${instruction}". Adjustment queued.`,
          });
          supervisor.saveCheckpoint(task);
          return NextResponse.json({ success: true, flag });
        }
      }
      return NextResponse.json({ error: "Task or flag not found" }, { status: 404 });
    }

    // 4. Default: Create New Overnight Task
    const goal: string = body.goal;
    if (!goal || typeof goal !== "string" || !goal.trim()) {
      return NextResponse.json({ error: "Goal is required" }, { status: 400 });
    }

    const toolchain: ToolchainType = body.toolchain || "node:22";
    const taskId = `task-${Date.now()}`;

    // Generate SPEC.md and decomposed milestones
    let planSpec: Awaited<ReturnType<typeof generatePlanSpec>> | null = null;
    let plannerResolutionError: string | null = null;
    const plannerRoundPromptTokens: number[] = [];
    let plannerTokenEconomics: JobTokenRollup | undefined;
    try {
      planSpec = await generatePlanSpec({
        taskId,
        goal,
        toolchain,
        scope: body.scope,
        onUsage: (usage) => {
          const p = usage.promptTokens > 0 ? usage.promptTokens : 0;
          const o = usage.outputTokens > 0 ? usage.outputTokens : 0;
          if (p <= 0 && o <= 0) return;
          if (p > 0) plannerRoundPromptTokens.push(p);
          plannerTokenEconomics = buildJobTokenRollup({
            rounds: (plannerTokenEconomics?.rounds ?? 0) + 1,
            promptTokens: (plannerTokenEconomics?.promptTokens ?? 0) + p,
            outputTokens: (plannerTokenEconomics?.outputTokens ?? 0) + o,
            compactions: 0,
          });
        },
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("could not resolve a valid artifact file target")) {
        plannerResolutionError = message;
      } else {
        throw err;
      }
    }
    const specMarkdown = planSpec ? planSpec.toMarkdown() : "";

    const defaultBranch = `feat/task-${taskId.replace(/^task-/, "").slice(0, 12)}`;
    const branchName = body.branchName || defaultBranch;

    const autoExecute = body.autoExecute !== false;
    const nowIso = new Date().toISOString();
    const journal: TaskManifest["journal"] = plannerResolutionError
      ? [
          {
            timestamp: nowIso,
            role: "planner",
            message: plannerResolutionError,
          },
          {
            timestamp: nowIso,
            role: "supervisor",
            message: "Execution was not started because planning failed.",
          },
        ]
      : [
          {
            timestamp: nowIso,
            role: "planner",
            message: `Decomposed goal into ${planSpec!.milestones.length} milestones. SPEC.md generated.`,
          },
        ];

    const manifest: TaskManifest = {
      taskId,
      goal,
      branchName,
      branch: branchName,
      toolchain,
      scope: body.scope,
      status: plannerResolutionError ? "parked" : "active",
      ...(plannerResolutionError ? { parkedReason: plannerResolutionError } : {}),
      milestones: planSpec ? planSpec.milestones : [],
      currentMilestoneIndex: 0,
      checkpoints: [],
      ambiguityFlags: [],
      autoDeployOnGreen: Boolean(body.autoDeployOnGreen),
      journal,
      startedAt: nowIso,
      updatedAt: nowIso,
      ...(plannerTokenEconomics ? { tokenEconomics: plannerTokenEconomics } : {}),
      ...(plannerRoundPromptTokens.length > 0
        ? { roundPromptTokens: plannerRoundPromptTokens }
        : {}),
    };

    tasksRegistry.set(taskId, manifest);
    supervisor.saveCheckpoint(manifest);

    // Task 4 (Sprint A2): Wire POST /api/tasks to trigger asynchronous executeTaskWithRecovery when autoExecute !== false
    if (!plannerResolutionError && autoExecute) {
      const abortController = new AbortController();
      activeAbortControllers.set(taskId, abortController);
      supervisor.setAbortController(taskId, abortController);
      activeExecutionSet.add(taskId);

      (async () => {
        try {
          const explicitRepoRoot = process.env.WORKSPACE_DIR || undefined;
          const executor = createProductionStepExecutor({
            signal: abortController.signal,
            ...(explicitRepoRoot ? { repoRoot: explicitRepoRoot } : {}),
          });
          const result = await supervisor.executeTaskWithRecovery(manifest, {
            stepExecutor: executor,
            signal: abortController.signal,
            ...(explicitRepoRoot ? { repoRoot: explicitRepoRoot } : {}),
          });
          tasksRegistry.set(taskId, result);
          supervisor.saveCheckpoint(result);
        } catch (err: unknown) {
          console.error(`[tasks] Task ${taskId} async execution error:`, err);
        } finally {
          activeExecutionSet.delete(taskId);
          activeAbortControllers.delete(taskId);
        }
      })().catch((err) => {
        console.error(`[tasks] Background task execution failure:`, err);
      });
    } else {
      activeExecutionSet.delete(taskId);
    }

    return NextResponse.json(
      {
        taskId,
        manifest,
        specMarkdown,
        status: plannerResolutionError ? "parked" : autoExecute ? "active" : "pending",
      },
      { status: 201 }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const taskId = url.searchParams.get("taskId");

  // Rehydrate all tasks from disk checkpoints
  const diskTasks = await supervisor.listAllTasks();
  const threadStore = new ThreadStore(resolveThreadsDir());
  const now = Date.now();
  for (const dt of diskTasks) {
    normalizeMilestoneProgressStates(dt.milestones);
    // Attach fresh live builder activity if available
    const liveHb =
      getBuilderActivity(dt.taskId) || (dt.threadId ? getBuilderActivity(dt.threadId) : null);
    if (liveHb) {
      dt.builderActivity = liveHb;
    }
    // If a task on disk claims status is 'active' but has no in-memory execution:
    // 1. If its linked thread has already settled, immediately reconcile task status to match.
    // 2. Otherwise, if stale (> 5m without update or builder activity), park it.
    if (dt.status === "active" && !activeExecutionSet.has(dt.taskId)) {
      let settledFromThread = false;
      if (dt.threadId) {
        try {
          const linkedThread = await threadStore.getThread(dt.threadId);
          if (
            linkedThread &&
            linkedThread.status !== "active" &&
            linkedThread.status !== "running"
          ) {
            dt.status =
              linkedThread.status === "failed"
                ? "failed"
                : linkedThread.status === "paused"
                  ? "paused"
                  : linkedThread.status === "completed"
                    ? "completed"
                    : "stopped";
            dt.parkedReason =
              dt.parkedReason ||
              linkedThread.stalledReason ||
              linkedThread.parkedReason ||
              "Linked thread settled";
            dt.updatedAt = new Date().toISOString();
            supervisor.saveCheckpoint(dt);
            settledFromThread = true;
          }
        } catch {
          // Non-fatal if linked thread cannot be read
        }
      }
      if (!settledFromThread) {
        const lastUpdate = Math.max(
          new Date(dt.updatedAt || dt.startedAt).getTime(),
          dt.builderActivity?.lastActivityAtMs ?? 0
        );
        if (now - lastUpdate > 5 * 60 * 1000) {
          dt.status = "parked";
          dt.parkedReason = "Execution interrupted or timed out";
          dt.updatedAt = new Date().toISOString();
          supervisor.saveCheckpoint(dt);
        }
      }
    }
    tasksRegistry.set(dt.taskId, dt);
  }

  const activeQuery = url.searchParams.get("active") === "true";
  if (!taskId || activeQuery) {
    const list = Array.from(tasksRegistry.values()).sort(
      (a, b) =>
        new Date(b.updatedAt || b.startedAt).getTime() -
        new Date(a.updatedAt || a.startedAt).getTime()
    );
    const activeTask = list.find((t) => t.status === "active") || list[0] || null;
    return NextResponse.json({ tasks: list, activeTask });
  }

  const task = await resolveTaskById(taskId);

  if (!task) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }

  let morningReport: MorningReport | null = null;
  if (task.status === "completed" || task.status === "parked") {
    morningReport = generateMorningReport({
      taskId: task.taskId,
      goal: task.goal,
      branch: task.branch || task.branchName || "feat/v2.5-overnight",
      gitHeadSha: task.checkpoints[task.checkpoints.length - 1]?.gitHeadSha || "HEAD",
      status: task.status,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
      milestones: task.milestones.map((m) => ({
        id: m.id,
        title: m.title,
        status: m.status,
        commitSha: m.commitSha,
        testsPassed: m.testsPassed ?? 0,
        testsFailed: m.testsFailed ?? 0,
        diffSummary: m.diffSummary,
      })),
      ambiguityFlags: task.ambiguityFlags,
      parkedItems: task.parkedReason ? [task.parkedReason] : [],
    });
  }

  return NextResponse.json({
    task,
    morningReport,
    activeWorkers: activeAbortControllers.has(taskId) ? 1 : 0,
    builderActivity:
      getBuilderActivity(taskId) ||
      (task.threadId ? getBuilderActivity(task.threadId) : null) ||
      task.builderActivity ||
      null,
  });
}

export async function DELETE(req: Request) {
  const url = new URL(req.url);
  const taskId = url.searchParams.get("taskId");

  if (!taskId) {
    return NextResponse.json({ error: "taskId is required" }, { status: 400 });
  }

  cancelTask(taskId);
  activeExecutionSet.delete(taskId);
  activeAbortControllers.delete(taskId);

  const task = tasksRegistry.get(taskId);
  if (task) {
    task.status = "cancelled";
    task.updatedAt = new Date().toISOString();
    task.journal.push({
      timestamp: new Date().toISOString(),
      role: "supervisor",
      message: "Cancellation token triggered. Worker pool returned to idle; VRAM released.",
    });
    supervisor.saveCheckpoint(task);
  }
  await unloadAllModels();

  return NextResponse.json({
    status: "cancelled",
    activeWorkers: 0,
  });
}
