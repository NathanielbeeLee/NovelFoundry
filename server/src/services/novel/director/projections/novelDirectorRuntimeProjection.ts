import type {
  DirectorRuntimePolicySnapshot,
  DirectorRuntimeProjection,
  DirectorRuntimeProjectionEvent,
  DirectorRuntimeSnapshot,
} from "@novelfoundry/shared/types/directorRuntime";
import { prisma } from "../../../../db/prisma";
import { ChapterExecutionProgressInspector } from "../runtime/ChapterExecutionProgressInspector";
import { DirectorEventProjectionService } from "../runtime/DirectorEventProjectionService";
import { directorUsageTelemetryQueryService } from "../runtime/DirectorUsageTelemetryQueryService";
import { buildDefaultDirectorPolicy } from "../runtime/directorRuntimeDefaults";
import type { DirectorWorkflowSeedPayload } from "../runtime/novelDirectorHelpers";
import { directorBookTokenBudgetService } from "../runtime/usage";
import {
  applyPendingManualRecoveryProjection,
  buildRuntimeOnlyProjection,
  isActiveRuntimeCommandLive,
  isDirectorRuntimeTableUnavailable,
  overlayActiveCommand,
  overlayRuntimeInstance,
  parseJsonOrNull,
  type ActiveRuntimeCommand,
  type RuntimeInstanceProjectionRow,
} from "./runtimeProjectionDomain";

export async function loadPersistentDirectorRuntimeProjection(
  taskId: string,
  projectionService = new DirectorEventProjectionService(),
): Promise<DirectorRuntimeProjection | null> {
  const TERMINAL_TASK_STATUSES = ["succeeded", "cancelled", "failed"];
  const [run, activeCommand, runtime, taskRow] = await Promise.all([
    prisma.directorRun.findUnique({
      where: { taskId },
      select: {
        id: true,
        novelId: true,
        entrypoint: true,
        policyJson: true,
        lastWorkspaceAnalysisJson: true,
        updatedAt: true,
        steps: {
          orderBy: [{ updatedAt: "desc" }, { startedAt: "desc" }],
          take: 30,
          select: {
            idempotencyKey: true,
            nodeKey: true,
            label: true,
            status: true,
            targetType: true,
            targetId: true,
            startedAt: true,
            finishedAt: true,
            error: true,
            policyDecisionJson: true,
          },
        },
        events: {
          orderBy: { occurredAt: "desc" },
          take: 30,
          select: {
            id: true,
            type: true,
            taskId: true,
            novelId: true,
            nodeKey: true,
            artifactId: true,
            artifactType: true,
            summary: true,
            affectedScope: true,
            severity: true,
            occurredAt: true,
            metadataJson: true,
          },
        },
      },
    }),
    prisma.directorRunCommand.findFirst({
      where: {
        taskId,
        status: { in: ["queued", "leased", "running"] },
        task: {
          status: { notIn: ["succeeded", "cancelled", "failed"] },
        },
      },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        commandType: true,
        status: true,
        leaseExpiresAt: true,
        updatedAt: true,
      },
    }) as Promise<ActiveRuntimeCommand | null>,
    prisma.directorRuntimeInstance.findFirst({
      where: { workflowTaskId: taskId },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        novelId: true,
        runId: true,
        status: true,
        currentStep: true,
        checkpointVersion: true,
        workerMessage: true,
        lastErrorMessage: true,
        lastHeartbeatAt: true,
        updatedAt: true,
        executions: {
          where: { status: { in: ["leased", "running"] } },
          orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
          take: 1,
          select: {
            id: true,
            stepType: true,
            resourceClass: true,
            workerId: true,
            slotId: true,
            status: true,
            startedAt: true,
            leaseExpiresAt: true,
            errorMessage: true,
          },
        },
        checkpoints: {
          orderBy: [{ version: "desc" }, { createdAt: "desc" }],
          take: 1,
          select: {
            summary: true,
            createdAt: true,
          },
        },
        commands: {
          orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
          take: 20,
          select: {
            id: true,
            commandType: true,
            status: true,
            leaseOwner: true,
            leaseExpiresAt: true,
            errorMessage: true,
            runAfter: true,
            startedAt: true,
            finishedAt: true,
            createdAt: true,
            updatedAt: true,
          },
        },
      },
    }).catch((error) => {
      if (isDirectorRuntimeTableUnavailable(error)) {
        return null;
      }
      throw error;
    }) as Promise<RuntimeInstanceProjectionRow | null>,
    prisma.novelWorkflowTask.findUnique({
      where: { id: taskId },
      select: { status: true, pendingManualRecovery: true, seedPayloadJson: true },
    }).catch(() => null),
  ]);
  const startupPreparation = parseJsonOrNull<DirectorWorkflowSeedPayload>(
    taskRow?.seedPayloadJson,
  )?.startupPreparation ?? null;

  const isTaskTerminal = taskRow
    ? TERMINAL_TASK_STATUSES.includes(taskRow.status)
    : false;
  const isPendingManualRecovery = Boolean(taskRow?.pendingManualRecovery);

  const liveActiveCommand = isActiveRuntimeCommandLive(activeCommand) ? activeCommand : null;

  if (!run) {
    if (!runtime || isTaskTerminal) {
      return null;
    }
    const chapterExecutionProgress = runtime.novelId
      ? await new ChapterExecutionProgressInspector().inspectNovel(runtime.novelId).catch(() => null)
      : null;
    const baseRuntimeOnly = buildRuntimeOnlyProjection(taskId, runtime);
    const runtimeOnly = isPendingManualRecovery
      ? applyPendingManualRecoveryProjection(baseRuntimeOnly)
      : liveActiveCommand
        ? overlayActiveCommand(baseRuntimeOnly, liveActiveCommand)
        : baseRuntimeOnly;
    return {
      ...runtimeOnly,
      startupPreparation,
      chapterExecutionProgress,
    };
  }

  const snapshot: DirectorRuntimeSnapshot = {
    schemaVersion: 1,
    runId: run.id,
    novelId: run.novelId,
    entrypoint: run.entrypoint,
    policy: parseJsonOrNull<DirectorRuntimePolicySnapshot>(run.policyJson)
      ?? {
        ...buildDefaultDirectorPolicy(),
        updatedAt: run.updatedAt.toISOString(),
      },
    steps: [...run.steps].reverse().map((step) => ({
      idempotencyKey: step.idempotencyKey,
      nodeKey: step.nodeKey,
      label: step.label,
      status: step.status as DirectorRuntimeSnapshot["steps"][number]["status"],
      targetType: step.targetType as DirectorRuntimeSnapshot["steps"][number]["targetType"],
      targetId: step.targetId,
      startedAt: step.startedAt.toISOString(),
      finishedAt: step.finishedAt?.toISOString() ?? null,
      error: step.error,
      policyDecision: parseJsonOrNull<DirectorRuntimeSnapshot["steps"][number]["policyDecision"]>(step.policyDecisionJson),
    })),
    events: [...run.events].reverse().map((event) => ({
      eventId: event.id,
      type: event.type as DirectorRuntimeSnapshot["events"][number]["type"],
      taskId: event.taskId,
      novelId: event.novelId,
      nodeKey: event.nodeKey,
      artifactId: event.artifactId,
      artifactType: event.artifactType as DirectorRuntimeSnapshot["events"][number]["artifactType"],
      summary: event.summary,
      affectedScope: event.affectedScope,
      severity: event.severity as DirectorRuntimeSnapshot["events"][number]["severity"],
      occurredAt: event.occurredAt.toISOString(),
      metadata: parseJsonOrNull<Record<string, unknown>>(event.metadataJson) ?? undefined,
    })),
    artifacts: [],
    lastWorkspaceAnalysis: parseJsonOrNull<DirectorRuntimeSnapshot["lastWorkspaceAnalysis"]>(
      run.lastWorkspaceAnalysisJson,
    ),
    updatedAt: run.updatedAt.toISOString(),
  };
  const projection = projectionService.buildSnapshotProjection(snapshot);
  if (!projection) {
    return null;
  }
  const [usageTelemetry, tokenBudget] = await Promise.all([
    directorUsageTelemetryQueryService.getTaskUsage(taskId, snapshot.steps),
    run.novelId
      ? directorBookTokenBudgetService.getBudgetSummary(run.novelId)
      : Promise.resolve(null),
  ]);
  const commandToOverlay = (isTaskTerminal || isPendingManualRecovery) ? null : liveActiveCommand;
  const runtimeToOverlay = (isTaskTerminal || isPendingManualRecovery) ? null : runtime;
  const chapterExecutionProgress = run.novelId
    ? await new ChapterExecutionProgressInspector().inspectNovel(run.novelId).catch(() => null)
    : null;
  const baseOverlay = overlayRuntimeInstance(
    overlayActiveCommand(projection, commandToOverlay),
    runtimeToOverlay,
    { activeCommand: commandToOverlay },
  );
  const finalProjection = isPendingManualRecovery && !isTaskTerminal
    ? applyPendingManualRecoveryProjection(baseOverlay)
    : baseOverlay;
  return {
    ...finalProjection,
    startupPreparation,
    chapterExecutionProgress,
    usageSummary: usageTelemetry.summary,
    tokenBudget,
    recentUsage: usageTelemetry.recentUsage,
    stepUsage: usageTelemetry.stepUsage,
    promptUsage: usageTelemetry.promptUsage,
  };
}

export async function loadPersistentDirectorRuntimeEventHistory(
  taskId: string,
  limit = 200,
): Promise<{
  events: DirectorRuntimeProjectionEvent[];
  totalCount: number;
  limit: number;
}> {
  const normalizedLimit = Math.max(1, Math.min(500, Math.round(limit)));
  const [totalCount, events] = await Promise.all([
    prisma.directorEvent.count({ where: { taskId } }),
    prisma.directorEvent.findMany({
      where: { taskId },
      orderBy: { occurredAt: "desc" },
      take: normalizedLimit,
      select: {
        id: true,
        type: true,
        nodeKey: true,
        artifactType: true,
        summary: true,
        severity: true,
        occurredAt: true,
      },
    }),
  ]);

  return {
    events: events.map((event) => ({
      eventId: event.id,
      type: event.type as DirectorRuntimeProjectionEvent["type"],
      summary: event.summary,
      nodeKey: event.nodeKey,
      artifactType: event.artifactType as DirectorRuntimeProjectionEvent["artifactType"],
      severity: event.severity as DirectorRuntimeProjectionEvent["severity"],
      occurredAt: event.occurredAt.toISOString(),
    })),
    totalCount,
    limit: normalizedLimit,
  };
}
