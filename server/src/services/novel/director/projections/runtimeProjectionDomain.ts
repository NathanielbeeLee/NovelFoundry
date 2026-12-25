import type {
  DirectorRunCommandStatus,
  DirectorRunCommandType,
  DirectorRuntimeProjection,
} from "@novelfoundry/shared/types/directorRuntime";

export function parseJsonOrNull<T>(value: string | null | undefined): T | null {
  if (!value?.trim()) {
    return null;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

export function isDirectorRuntimeTableUnavailable(error: unknown): boolean {
  return Boolean(
    error
      && typeof error === "object"
      && "code" in error
      && ((error as { code?: unknown }).code === "P2021" || (error as { code?: unknown }).code === "P2022"),
  );
}

export type ActiveRuntimeCommand = {
  id: string;
  commandType: DirectorRunCommandType;
  status: DirectorRunCommandStatus;
  leaseExpiresAt?: Date | null;
  updatedAt: Date;
};

export function isActiveRuntimeCommandLive(
  command: ActiveRuntimeCommand | null | undefined,
  now = new Date(),
): command is ActiveRuntimeCommand {
  if (!command) {
    return false;
  }
  if (
    (command.status === "leased" || command.status === "running")
    && command.leaseExpiresAt
    && command.leaseExpiresAt.getTime() <= now.getTime()
  ) {
    return false;
  }
  return true;
}

export function applyPendingManualRecoveryProjection(
  projection: DirectorRuntimeProjection,
): DirectorRuntimeProjection {
  return {
    ...projection,
    status: "waiting_approval",
    requiresUserAction: true,
    waitingReason: "服务重启后任务已暂停，等待手动恢复。",
    headline: "任务已暂停，等待手动恢复",
    currentLabel: "服务重启后任务已暂停，需要你确认后再继续推进。",
    detail: "你可以点击“恢复执行”从上次检查点安全接续，系统不会自动在后台继续执行。",
    nextAutomaticAction: null,
  };
}

export type RuntimeInstanceProjectionRow = {
  id: string;
  novelId: string | null;
  runId: string | null;
  status: string;
  currentStep: string | null;
  checkpointVersion: number;
  workerMessage: string | null;
  lastErrorMessage: string | null;
  lastHeartbeatAt: Date | null;
  updatedAt: Date;
  executions: Array<{
    id: string;
    stepType: string;
    resourceClass: string | null;
    workerId: string | null;
    slotId: string | null;
    status: string;
    startedAt: Date | null;
    leaseExpiresAt: Date | null;
    errorMessage?: string | null;
  }>;
  checkpoints: Array<{
    summary: string | null;
    createdAt: Date;
  }>;
  commands: Array<{
    id: string;
    commandType: string;
    status: string;
    leaseOwner: string | null;
    leaseExpiresAt: Date | null;
    errorMessage?: string | null;
    runAfter?: Date | null;
    startedAt?: Date | null;
    finishedAt?: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }>;
};

function runtimeStatusToProjectionStatus(status: string): DirectorRuntimeProjection["status"] {
  if (status === "waiting_gate") {
    return "waiting_approval";
  }
  if (status === "failed_recoverable" || status === "failed_hard" || status === "cancelled") {
    return "failed";
  }
  if (status === "completed") {
    return "completed";
  }
  return "running";
}

function runtimeWaitingReason(status: string): string | null {
  if (status === "waiting_worker") {
    return "等待后台执行资源";
  }
  if (status === "waiting_llm_resource") {
    return "等待模型资源";
  }
  if (status === "waiting_retry") {
    return "等待自动重试";
  }
  if (status === "waiting_gate") {
    return "等待确认";
  }
  return null;
}

function splitLeaseOwner(value: string | null | undefined): {
  workerId: string | null;
  slotId: string | null;
} {
  if (!value?.trim()) {
    return { workerId: null, slotId: null };
  }
  const [workerId, ...slotParts] = value.split(":");
  return {
    workerId: workerId || value,
    slotId: slotParts.length > 0 ? slotParts.join(":") : null,
  };
}

function runtimeHeadline(runtime: RuntimeInstanceProjectionRow): {
  headline: string;
  currentLabel: string;
  detail: string;
} {
  const activeExecution = runtime.executions[0] ?? null;
  if (activeExecution) {
    return {
      headline: "自动导演正在处理这本书",
      currentLabel: runtime.workerMessage || "AI 正在推进当前自动导演任务。",
      detail: activeExecution.resourceClass
        ? `当前执行资源：${activeExecution.resourceClass}`
        : "后台执行器正在处理当前任务。",
    };
  }
  const waitingReason = runtimeWaitingReason(runtime.status);
  if (waitingReason) {
    return {
      headline: "自动导演等待执行资源",
      currentLabel: runtime.workerMessage || waitingReason,
      detail: "系统会在后台资源可用后自动接续这本书。",
    };
  }
  if (runtime.status === "completed") {
    return {
      headline: "自动导演已保存进度",
      currentLabel: runtime.workerMessage || runtime.checkpoints[0]?.summary || "当前自动导演进度已保存。",
      detail: "可以继续查看或发起下一次自动推进。",
    };
  }
  if (runtime.status === "cancelled") {
    return {
      headline: "自动导演已停止",
      currentLabel: runtime.workerMessage || "当前自动导演任务已停止。",
      detail: "可以在需要时重新继续自动导演。",
    };
  }
  return {
    headline: "自动导演正在运行",
    currentLabel: runtime.workerMessage || "AI 正在推进当前自动导演任务。",
    detail: "系统会持续保存进度并自动接续。",
  };
}

export function buildWorkerHealth(runtime: RuntimeInstanceProjectionRow): DirectorRuntimeProjection["workerHealth"] {
  const now = new Date();
  const queued = runtime.commands.filter((command) => command.status === "queued");
  const leased = runtime.commands.filter((command) => command.status === "leased");
  const running = runtime.commands.filter((command) => command.status === "running");
  const staleCommands = runtime.commands.filter((command) => {
    if (command.status === "stale") {
      return true;
    }
    if ((command.status === "leased" || command.status === "running") && command.leaseExpiresAt) {
      return command.leaseExpiresAt.getTime() < now.getTime();
    }
    return false;
  });
  const activeExecution = runtime.executions[0] ?? null;
  const activeExecutionStale = Boolean(
    activeExecution?.leaseExpiresAt
      && activeExecution.leaseExpiresAt.getTime() < now.getTime(),
  );
  const current = running[0] ?? leased[0] ?? queued[0] ?? runtime.commands[0] ?? null;
  const owner = splitLeaseOwner(current?.leaseOwner);
  const oldestQueued = queued
    .slice()
    .sort((left, right) => (left.runAfter ?? left.createdAt).getTime() - (right.runAfter ?? right.createdAt).getTime())[0] ?? null;
  const blockedReason = runtime.lastErrorMessage ?? current?.errorMessage ?? activeExecution?.errorMessage ?? null;
  const derivedState = (() => {
    if (activeExecutionStale || staleCommands.length > 0) {
      return "auto_recovering" as const;
    }
    if (activeExecution?.status === "running") {
      return "running_step" as const;
    }
    if (runtime.status === "waiting_gate") {
      return "waiting_gate" as const;
    }
    if (activeExecution?.status === "leased" || leased.length > 0) {
      return "leased_starting" as const;
    }
    if (queued.length > 0) {
      return "queued_waiting_worker" as const;
    }
    if (runtime.status === "failed_recoverable") {
      return "failed_recoverable" as const;
    }
    if (runtime.status === "failed_hard") {
      return "failed_hard" as const;
    }
    if (runtime.status === "cancelled") {
      return "cancelled" as const;
    }
    if (runtime.status === "completed") {
      return "succeeded" as const;
    }
    return "idle" as const;
  })();
  const nextAction = (() => {
    if (derivedState === "auto_recovering") return "recover_stale_command" as const;
    if (derivedState === "running_step") return "continue_running" as const;
    if (derivedState === "leased_starting") return "wait_for_lease_start" as const;
    if (derivedState === "queued_waiting_worker") return "wait_for_worker" as const;
    if (derivedState === "waiting_gate" || derivedState === "failed_recoverable" || derivedState === "failed_hard") {
      return "requires_user_action" as const;
    }
    return "none" as const;
  })();
  return {
    derivedState,
    message: runtime.workerMessage ?? runtimeWaitingReason(runtime.status),
    queuedCommandCount: queued.length,
    leasedCommandCount: leased.length,
    runningCommandCount: running.length,
    staleCommandCount: staleCommands.length + (activeExecutionStale ? 1 : 0),
    oldestQueuedAt: oldestQueued ? (oldestQueued.runAfter ?? oldestQueued.createdAt).toISOString() : null,
    oldestQueuedWaitMs: oldestQueued ? Math.max(0, now.getTime() - (oldestQueued.runAfter ?? oldestQueued.createdAt).getTime()) : null,
    currentCommandId: current?.id ?? null,
    currentCommandType: current?.commandType ?? null,
    currentWorkerId: activeExecution?.workerId ?? owner.workerId,
    currentSlotId: activeExecution?.slotId ?? owner.slotId,
    currentExecutionId: activeExecution?.id ?? null,
    currentExecutionStatus: activeExecution?.status ?? null,
    currentLeaseExpiresAt: activeExecution?.leaseExpiresAt?.toISOString() ?? current?.leaseExpiresAt?.toISOString() ?? null,
    blockedReason,
    lastErrorMessage: blockedReason,
    nextAction,
    lastCommandAt: current?.updatedAt.toISOString() ?? null,
  };
}

function canOverlayLegacyRuntimeInstance(
  projection: DirectorRuntimeProjection,
  runtime: RuntimeInstanceProjectionRow | null,
  activeCommand?: ActiveRuntimeCommand | null,
): runtime is RuntimeInstanceProjectionRow {
  if (!runtime) {
    return false;
  }
  if (isActiveRuntimeCommandLive(activeCommand)) {
    return false;
  }
  if (projection.runId && runtime.runId !== projection.runId) {
    return false;
  }
  const projectionUpdatedMs = Date.parse(projection.updatedAt);
  const runtimeUpdatedMs = runtime.updatedAt.getTime();
  if (Number.isFinite(projectionUpdatedMs) && runtimeUpdatedMs < projectionUpdatedMs) {
    return false;
  }
  return true;
}

export function overlayRuntimeInstance(
  projection: DirectorRuntimeProjection,
  runtime: RuntimeInstanceProjectionRow | null,
  options?: { activeCommand?: ActiveRuntimeCommand | null },
): DirectorRuntimeProjection {
  if (!canOverlayLegacyRuntimeInstance(projection, runtime, options?.activeCommand)) {
    return projection;
  }
  const activeExecution = runtime.executions[0] ?? null;
  const workerHealth = buildWorkerHealth(runtime);
  const hasExpiredLease = workerHealth?.derivedState === "auto_recovering";
  if (hasExpiredLease && (projection.status === "waiting_approval" || projection.status === "failed")) {
    return {
      ...projection,
      workerHealth,
    };
  }
  const copy = runtimeHeadline(runtime);
  return {
    ...projection,
    runtimeId: runtime.id,
    runtimeStatus: runtime.status,
    status: runtimeStatusToProjectionStatus(runtime.status),
    currentAction: runtime.currentStep,
    waitingReason: runtimeWaitingReason(runtime.status),
    activeExecution: activeExecution
      ? {
        executionId: activeExecution.id,
        stepType: activeExecution.stepType,
        resourceClass: activeExecution.resourceClass,
        workerId: activeExecution.workerId,
        slotId: activeExecution.slotId,
        status: activeExecution.status,
        startedAt: activeExecution.startedAt?.toISOString() ?? null,
        leaseExpiresAt: activeExecution.leaseExpiresAt?.toISOString() ?? null,
      }
      : null,
    resourceClass: activeExecution?.resourceClass ?? null,
    checkpointSummary: runtime.checkpoints[0]?.summary ?? null,
    nextAutomaticAction: runtime.status === "completed" ? null : "系统会自动接续当前自动导演任务。",
    workerHealth,
    headline: copy.headline,
    currentLabel: copy.currentLabel,
    detail: copy.detail,
    requiresUserAction: runtime.status === "waiting_gate" || runtime.status === "failed_hard",
    updatedAt: runtime.updatedAt.getTime() > Date.parse(projection.updatedAt)
      ? runtime.updatedAt.toISOString()
      : projection.updatedAt,
  };
}

export function buildRuntimeOnlyProjection(
  taskId: string,
  runtime: RuntimeInstanceProjectionRow,
): DirectorRuntimeProjection {
  const copy = runtimeHeadline(runtime);
  return {
    runId: runtime.runId ?? runtime.id,
    novelId: runtime.novelId,
    runtimeId: runtime.id,
    runtimeStatus: runtime.status,
    status: runtimeStatusToProjectionStatus(runtime.status),
    currentAction: runtime.currentStep,
    waitingReason: runtimeWaitingReason(runtime.status),
    activeExecution: runtime.executions[0]
      ? {
        executionId: runtime.executions[0].id,
        stepType: runtime.executions[0].stepType,
        resourceClass: runtime.executions[0].resourceClass,
        workerId: runtime.executions[0].workerId,
        slotId: runtime.executions[0].slotId,
        status: runtime.executions[0].status,
        startedAt: runtime.executions[0].startedAt?.toISOString() ?? null,
        leaseExpiresAt: runtime.executions[0].leaseExpiresAt?.toISOString() ?? null,
      }
      : null,
    resourceClass: runtime.executions[0]?.resourceClass ?? null,
    checkpointSummary: runtime.checkpoints[0]?.summary ?? null,
    nextAutomaticAction: runtime.status === "completed" ? null : "系统会自动接续当前自动导演任务。",
    currentNodeKey: runtime.currentStep,
    currentLabel: copy.currentLabel,
    headline: copy.headline,
    detail: copy.detail,
    lastEventSummary: runtime.workerMessage ?? null,
    requiresUserAction: runtime.status === "waiting_gate" || runtime.status === "failed_hard",
    blockedReason: runtime.lastErrorMessage,
    blockingReason: runtime.lastErrorMessage,
    policyMode: "run_until_gate",
    updatedAt: runtime.updatedAt.toISOString(),
    recentEvents: runtime.commands.slice(0, 5).map((command) => ({
      eventId: `${taskId}:${command.id}`,
      type: "node_heartbeat",
      summary: command.status === "queued" ? "自动导演等待后台执行资源。" : "自动导演正在处理这本书。",
      occurredAt: command.updatedAt.toISOString(),
      severity: "low",
    })),
    workerHealth: buildWorkerHealth(runtime),
  };
}

function resolveActiveCommandCopy(command: ActiveRuntimeCommand): {
  headline: string;
  currentLabel: string;
  detail: string;
} {
  if (command.status === "queued") {
    if (command.commandType === "confirm_candidate") {
      return {
        headline: "AI 正在处理书级方向",
        currentLabel: "书级方向提交完成，等待 AI 创建小说项目。",
        detail: "后台执行器接手后，会创建小说并继续后续流程。",
      };
    }
    return {
      headline: "AI 自动导演等待后台接手",
      currentLabel: "任务进入后台队列，正在等待后台执行器接手。",
      detail: "后台执行器接手后会从当前位置继续推进。",
    };
  }
  if (command.status === "leased") {
    return {
      headline: "后台执行器正在接手",
      currentLabel: "后台执行器正在接手任务。",
      detail: "任务分配给后台执行器，即将进入实际执行。",
    };
  }
  if (command.commandType === "confirm_candidate") {
    return {
      headline: "AI 正在创建小说项目",
      currentLabel: "正在根据选择方向创建小说项目。",
      detail: "AI 正在把你选择的书级方向落成小说项目，并接上后续流程。",
    };
  }
  return {
    headline: "AI 正在推进自动导演",
    currentLabel: "后台执行器正在推进自动导演流程。",
    detail: "AI 正在后台处理当前任务，完成后会写入新的进度。",
  };
}

export function overlayActiveCommand(
  projection: DirectorRuntimeProjection,
  command: ActiveRuntimeCommand | null,
): DirectorRuntimeProjection {
  if (!isActiveRuntimeCommandLive(command)) {
    return projection;
  }
  if (command.status === "running" && projection.status === "running") {
    return projection;
  }
  const copy = resolveActiveCommandCopy(command);
  return {
    ...projection,
    status: "running",
    headline: copy.headline,
    currentLabel: copy.currentLabel,
    detail: copy.detail,
    requiresUserAction: false,
    blockedReason: null,
    blockingReason: null,
    updatedAt: command.updatedAt.getTime() > Date.parse(projection.updatedAt)
      ? command.updatedAt.toISOString()
      : projection.updatedAt,
  };
}
