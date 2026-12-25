const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { prisma } = require("../dist/db/prisma.js");
const { ChapterSaveConflictError } = require("../dist/services/novel/coreCrud/index.js");
const { ChapterRepairStreamRuntime } = require("../dist/services/novel/runtime/repair/ChapterRepairStreamRuntime.js");
const { ChapterPipelineRuntimeAdapter } = require("../dist/services/novel/runtime/ChapterPipelineRuntimeAdapter.js");
const { NovelPipelineRuntimeService } = require("../dist/services/novel/NovelPipelineRuntimeService.js");
const { RecoveryTaskService } = require("../dist/services/task/RecoveryTaskService.js");
const { overlayRuntimeInstance } = require("../dist/services/novel/director/projections/runtimeProjectionDomain.js");
const { loadPersistentDirectorRuntimeProjection } = require("../dist/services/novel/director/projections/novelDirectorRuntimeProjection.js");
const { directorUsageTelemetryQueryService } = require("../dist/services/novel/director/runtime/DirectorUsageTelemetryQueryService.js");
const { fetchNovelContextRow } = require("../dist/services/novel/runtime/context/novelContextLoader.js");
const { buildContentHash } = require("../dist/services/novel/artifacts/domain/ChapterSourceIdentity.js");
const { streamToSSE } = require("../dist/llm/streaming.js");
const { TimelineFinalizationCheckpointStore } = require("../dist/services/novel/runtime/timelineFinalization/infrastructure/TimelineFinalizationCheckpointStore.js");
const { writeToolDefinitions } = require("../dist/agents/tools/writeTools.js");
const { buildAlternativePathFromRejectedApproval } = require("../dist/agents/runtime/runtimeHelpers.js");
const { buildDirectorDashboardView } = require("../dist/services/novel/director/projections/DirectorDashboardViewBuilder.js");
const { ChapterTimelineFinalizationService } = require("../dist/services/novel/runtime/timelineFinalization/application/ChapterTimelineFinalizationService.js");
const promptRunner = require("../dist/prompting/core/promptRunner.js");

test("A1: ChapterRepairStreamRuntime.createRepairStream binds initial prose baseline, enforces CAS on save & approval, and blocks closing issues on conflict", async () => {
  const originals = {
    novelFindUnique: prisma.novel.findUnique,
    chapterFindFirst: prisma.chapter.findFirst,
    novelBibleFindUnique: prisma.novelBible.findUnique,
    auditIssueFindMany: prisma.auditIssue.findMany,
    streamTextPrompt: promptRunner.streamTextPrompt,
  };
  const calls = [];
  let capturedSaveExpected;
  let capturedApproveExpected;
  let approveShouldConflict = false;

  prisma.novel.findUnique = async () => ({ id: "novel-1", title: "测试小说" });
  prisma.chapter.findFirst = async () => ({
    id: "chapter-20",
    novelId: "novel-1",
    order: 20,
    title: "第二十章",
    content: "作者原本的正文 A",
    proseLocked: false,
  });
  prisma.novelBible.findUnique = async () => null;
  prisma.auditIssue.findMany = async () => [{
    id: "issue-1",
    code: "legacy_logic",
    severity: "high",
    auditType: "character",
    evidence: "旧问题",
    fixSuggestion: "修改",
    report: { legacyScoreJson: null },
  }];
  promptRunner.streamTextPrompt = async () => ({
    stream: (async function* () {
      yield { content: "AI 修复稿 A'" };
    })(),
    complete: Promise.resolve({ output: "AI 修复稿 A'" }),
  });

  try {
    const runtime = new ChapterRepairStreamRuntime({
      assembler: {
        async assemble() {
          return {
            contextPackage: {
              novel: { id: "novel-1", title: "测试小说" },
              chapter: { id: "chapter-20", title: "第二十章", order: 20, content: "作者原本的正文 A" },
              openAuditIssues: [],
              continuation: {},
              chapterWriteContext: {
                bookFraming: {
                  title: "测试小说",
                  genre: "都市",
                  targetAudience: "新手读者",
                  sellingPoint: "高压开局",
                  first30ChapterPromise: "推进主线",
                  narrativePov: "limited-third-person",
                  pacePreference: "fast",
                  emotionIntensity: "high",
                  toneGuardrails: [],
                  hardConstraints: [],
                },
                bookContract: {
                  readingPromise: "推进主线",
                  protagonistFantasy: "反压逆袭",
                  coreSellingPoint: "高压开局",
                  chapter3Payoff: "初战告捷",
                  chapter10Payoff: "阶层跃迁",
                  chapter30Payoff: "揭开真相",
                  escalationLadder: "步步升级",
                  relationshipMainline: "双强博弈",
                  absoluteRedLines: [],
                },
                macroConstraints: null,
                volumeWindow: {
                  volumeId: "v1",
                  sortOrder: 1,
                  title: "第一卷",
                  missionSummary: "推进主线",
                  adjacentSummary: "无",
                  pendingPayoffs: [],
                  softFutureSummary: "无",
                },
                chapterMission: {
                  chapterId: "chapter-20",
                  chapterOrder: 20,
                  title: "第二十章",
                  objective: "推进主线",
                  expectation: "推进主线",
                  planRole: "pressure",
                  hookTarget: "留下悬念",
                  mustAdvance: ["推进主线"],
                  mustPreserve: [],
                  riskNotes: [],
                  targetWordCount: 3000,
                },
                nextAction: "write_chapter",
                chapterStateGoal: null,
                protectedSecrets: [],
                payoffDirectives: [],
                chapterBoundary: null,
                lengthBudget: null,
                scenePlan: null,
                participants: [{ id: "char-1", name: "主角", role: "主角" }],
                characterBehaviorGuides: [],
                activeRelationStages: [],
                pendingCandidateGuards: [],
                ledgerPendingItems: [],
                ledgerUrgentItems: [],
                ledgerOverdueItems: [],
                ledgerSummary: null,
                localStateSummary: "推进中",
                openConflictSummaries: [],
                recentChapterSummaries: [],
                openingAntiRepeatHint: "Recent openings: none.",
                styleConstraints: [],
                continuationConstraints: [],
                completedMilestones: [],
                recentScenePatterns: [],
                characterHardFacts: [],
              },
            },
          };
        },
      },
      auditService: {
        async auditChapter() {
          return { issues: [{ severity: "high", category: "logic", evidence: "旧问题", fixSuggestion: "修改" }] };
        },
      },
      artifactSyncService: {
        async syncChapterArtifacts() {
          calls.push("syncChapterArtifacts");
        },
      },
      contentFinalizationService: {
        async finalizeChapterContent({ content }) {
          calls.push("finalizeChapterContent");
          return {
            finalContent: content,
            needsRepair: false,
            runtimePackage: {
              audit: {
                score: { coherence: 90, repetition: 90, engagement: 90, pacing: 90, voice: 90, overall: 90 },
                hasBlockingIssues: false,
                openIssues: [],
              },
            },
          };
        },
      },
      lifecycleService: {
        async saveWorkingContent(input) {
          capturedSaveExpected = input.expectedContent;
          if (!approveShouldConflict) {
            throw new ChapterSaveConflictError(
              {
                code: "CHAPTER_CONTENT_CONFLICT",
                chapterId: input.chapterId,
                currentContent: "作者等待修复期间保存的新稿 B",
                updatedAt: "2026-12-25T00:00:00.000Z",
              },
              "章节正文在 AI 处理期间已被修改，已阻止覆盖并保留你的最新内容。",
            );
          }
          return input.content;
        },
        async markGenerationState(_chapterId, _state, options) {
          capturedApproveExpected = options?.expectedContent;
          throw new ChapterSaveConflictError({
            code: "CHAPTER_CONTENT_CONFLICT",
            chapterId: "chapter-20",
            currentContent: "同步期间作者保存的新稿 C",
            updatedAt: "2026-12-25T00:01:00.000Z",
          });
        },
      },
      async resolveAuditIssues() {
        calls.push("resolveAuditIssues");
      },
    });

    // Case 1: conflict during saveWorkingContent aborts before finalization/sync.
    const repair1 = await runtime.createRepairStream("novel-1", "chapter-20", {
      repairMode: "heavy_repair",
      auditIssueIds: [],
    });
    await assert.rejects(
      () => repair1.onDone("AI 修复稿 A'", { writeFrame() {} }),
      (error) => error instanceof ChapterSaveConflictError && error.details.code === "CHAPTER_CONTENT_CONFLICT",
    );
    assert.equal(capturedSaveExpected, "作者原本的正文 A");
    assert.deepEqual(calls, []);

    // Case 2: conflict during final approval aborts before closing old audit issues.
    approveShouldConflict = true;
    const repair2 = await runtime.createRepairStream("novel-1", "chapter-20", {
      repairMode: "heavy_repair",
      auditIssueIds: ["issue-1"],
    });
    await assert.rejects(
      () => repair2.onDone("AI 修复稿 A'", { writeFrame() {} }),
      (error) => error instanceof ChapterSaveConflictError,
    );
    assert.equal(capturedApproveExpected, "AI 修复稿 A'");
    assert.equal(calls.includes("resolveAuditIssues"), false);
  } finally {
    prisma.novel.findUnique = originals.novelFindUnique;
    prisma.chapter.findFirst = originals.chapterFindFirst;
    prisma.novelBible.findUnique = originals.novelBibleFindUnique;
    prisma.auditIssue.findMany = originals.auditIssueFindMany;
    promptRunner.streamTextPrompt = originals.streamTextPrompt;
  }
});

test("A1: SSE stream error frame preserves structured AppError code and conflict data", async () => {
  const frames = [];
  const fakeRes = {
    writableEnded: false,
    headersSent: false,
    setHeader() {},
    flushHeaders() {},
    write(chunk) {
      const line = String(chunk).trim();
      if (line.startsWith("data:")) {
        frames.push(JSON.parse(line.slice(5).trim()));
      }
    },
    end() {
      this.writableEnded = true;
    },
    on() {},
    once() {},
    removeListener() {},
  };

  await streamToSSE(
    fakeRes,
    (async function* () {
      yield { content: "片段" };
    })(),
    async () => {
      throw new ChapterSaveConflictError({
        code: "CHAPTER_CONTENT_CONFLICT",
        chapterId: "chapter-20",
        currentContent: "作者最新正文",
        updatedAt: "2026-12-25T00:00:00.000Z",
      });
    },
  );

  const errorFrame = frames.find((frame) => frame.type === "error");
  assert.ok(errorFrame, "expected SSE error frame");
  assert.equal(errorFrame.code, "CHAPTER_CONTENT_CONFLICT");
  assert.equal(errorFrame.data.chapterId, "chapter-20");
  assert.equal(errorFrame.data.currentContent, "作者最新正文");
});

test("A1: agent apply_chapter_patch rejects full_replace when chapter prose drifted after approval preview", async () => {
  const originalFindFirst = prisma.chapter.findFirst;
  prisma.chapter.findFirst = async () => ({
    id: "chapter-20",
    novelId: "novel-1",
    content: "审批等待期间作者修改的新稿 B",
    updatedAt: new Date("2026-12-25T00:00:00.000Z"),
  });

  try {
    await assert.rejects(
      () => writeToolDefinitions.apply_chapter_patch.execute({}, {
        novelId: "novel-1",
        chapterId: "chapter-20",
        mode: "full_replace",
        content: "基于旧稿 A 的全文替换",
        expectedContent: "审批预览时的旧稿 A",
        dryRun: false,
      }),
      (error) => error instanceof ChapterSaveConflictError && error.details.code === "CHAPTER_CONTENT_CONFLICT",
    );
  } finally {
    prisma.chapter.findFirst = originalFindFirst;
  }
});

test("A2: recoverStalePipelineJobs settles only stale pending cancellations, passes staleCutoff, and propagates orphan DB errors", async () => {
  const calls = [];
  const runtimeService = new NovelPipelineRuntimeService(
    {
      async listPendingCancellationPipelineJobs() {
        calls.push(["unexpected-all-cancellations"]);
        return [{ id: "job-fresh-cancelling", status: "cancelled" }];
      },
      async listStalePendingCancellationPipelineJobs(cutoff) {
        calls.push(["stale-cancellations", cutoff instanceof Date]);
        return [{ id: "job-stale-cancelling", status: "cancelled" }];
      },
      async listRecoverablePipelineJobs() {
        return [];
      },
      async listStaleRecoverablePipelineJobs() {
        return [{ id: "job-stale", status: "running" }];
      },
      async markPipelineJobCancelled(jobId) {
        calls.push(["cancelled", jobId]);
      },
      async markPipelineJobPendingManualRecovery() {},
      async resumePipelineJob(jobId, options) {
        calls.push(["resume", jobId, options.requireAutoRecoverable, options.staleCutoff instanceof Date]);
      },
      async markPipelineJobFailed(jobId, message) {
        calls.push(["failed", jobId, message]);
      },
    },
    async () => new Set(),
  );

  await runtimeService.recoverStalePipelineJobs(new Date("2026-12-25T00:00:00.000Z"), 60_000);

  assert.deepEqual(calls, [
    ["stale-cancellations", true],
    ["cancelled", "job-stale-cancelling"],
    ["resume", "job-stale", true, true],
  ]);

  const brokenOrphanService = new NovelPipelineRuntimeService(
    {
      async listPendingCancellationPipelineJobs() { return []; },
      async listStalePendingCancellationPipelineJobs() { return []; },
      async listRecoverablePipelineJobs() { return [{ id: "job-1", status: "running" }]; },
      async listStaleRecoverablePipelineJobs() { return []; },
      async markPipelineJobCancelled() {},
      async markPipelineJobPendingManualRecovery() {},
      async resumePipelineJob() {},
      async markPipelineJobFailed() {},
    },
    async () => {
      throw new Error("orphan lookup database unavailable");
    },
  );
  await assert.rejects(
    () => brokenOrphanService.markPendingPipelineJobsForManualRecovery(),
    /orphan lookup database unavailable/,
  );
});

test("A3: RecoveryTaskService isolates auxiliary failures, retries only failed auxiliary domains, blocks waitUntilReady after core failure, and prevents overlapping core retries", async () => {
  const calls = [];
  let imageAttempts = 0;
  let styleAttempts = 0;
  let bookAttempts = 0;

  const auxService = new RecoveryTaskService(
    undefined,
    undefined,
    undefined,
    undefined,
    {
      async markPendingBookAnalysesForManualRecovery() {
        bookAttempts += 1;
        calls.push(`book_${bookAttempts}`);
        if (bookAttempts === 1) throw new Error("book_analysis timeout");
      },
      async markPendingImageTasksForManualRecovery() {
        imageAttempts += 1;
        calls.push(`image_${imageAttempts}`);
        if (imageAttempts === 1) throw new Error("image db locked");
      },
      async markPendingAutoDirectorTasksForManualRecovery() {
        calls.push("auto_director");
      },
      async markPendingPipelineJobsForManualRecovery() {
        calls.push("pipeline");
      },
      async markPendingStyleTasksForManualRecovery() {
        styleAttempts += 1;
        calls.push(`style_${styleAttempts}`);
      },
    },
  );

  await auxService.initializeCorePendingRecoveries();
  await auxService.waitUntilReady();

  const firstAux = await auxService.initializeAuxiliaryPendingRecoveries();
  assert.deepEqual(firstAux.failedDomains, ["book_analysis", "image_generation"]);
  const secondAux = await auxService.initializeAuxiliaryPendingRecoveries();
  assert.deepEqual(secondAux.failedDomains, []);
  assert.equal(styleAttempts, 1, "already-ready auxiliary domain must not be re-scanned on retry");
  assert.equal(bookAttempts, 2);
  assert.equal(imageAttempts, 2);

  // Core failure: waitUntilReady must reject, and sibling initializer must finish before retry starts.
  let pipelineInFlight = 0;
  let maxPipelineOverlap = 0;
  let releasePipeline;
  let directorAttempts = 0;

  const coreFailService = new RecoveryTaskService(
    undefined,
    undefined,
    undefined,
    undefined,
    {
      async markPendingBookAnalysesForManualRecovery() {},
      async markPendingImageTasksForManualRecovery() {},
      async markPendingAutoDirectorTasksForManualRecovery() {
        directorAttempts += 1;
        if (directorAttempts === 1) {
          throw new Error("core director recovery failed");
        }
      },
      async markPendingPipelineJobsForManualRecovery() {
        pipelineInFlight += 1;
        maxPipelineOverlap = Math.max(maxPipelineOverlap, pipelineInFlight);
        if (directorAttempts === 1) {
          await new Promise((resolve) => { releasePipeline = resolve; });
        }
        pipelineInFlight -= 1;
      },
      async markPendingStyleTasksForManualRecovery() {},
    },
  );

  const firstCore = coreFailService.initializeCorePendingRecoveries();
  const concurrentCore = coreFailService.initializeCorePendingRecoveries();
  assert.equal(firstCore, concurrentCore, "concurrent callers share in-flight core barrier");
  releasePipeline();
  await assert.rejects(() => firstCore, /core director recovery failed/);
  assert.equal(maxPipelineOverlap, 1);

  await assert.rejects(() => coreFailService.waitUntilReady(), /core director recovery failed/);

  await coreFailService.initializeCorePendingRecoveries();
  await coreFailService.waitUntilReady();
  assert.equal(directorAttempts, 2);
});

test("A4: legacy runtime guard blocks mismatched/stale/expired leases, terminal no-run tasks, and pendingManualRecovery queued commands", async () => {
  const waitingProjection = {
    taskId: "task-1",
    runId: "run-new",
    novelId: "novel-1",
    status: "waiting_approval",
    headline: "等待作者确认",
    currentLabel: "等待确认继续",
    detail: "请确认下一步",
    requiresUserAction: true,
    currentAction: "wait_gate",
    waitingReason: "等待确认",
    blockedReason: null,
    blockingReason: null,
    updatedAt: "2026-12-03T10:00:00.000Z",
    steps: [],
    events: [],
    artifacts: [],
  };

  // Expired running execution on same run must not downgrade waiting_approval -> running.
  const expiredRunningRuntime = {
    id: "rt-expired",
    novelId: "novel-1",
    runId: "run-new",
    status: "running",
    currentStep: "resume_from_checkpoint",
    checkpointVersion: 2,
    workerMessage: "旧心跳",
    lastErrorMessage: null,
    lastHeartbeatAt: new Date("2026-12-03T10:01:00.000Z"),
    updatedAt: new Date("2026-12-03T10:02:00.000Z"),
    executions: [{
      id: "exec-1",
      stepType: "resume_from_checkpoint",
      resourceClass: "writer",
      workerId: "dead-worker",
      slotId: "slot-1",
      status: "running",
      startedAt: new Date("2026-12-03T10:00:00.000Z"),
      leaseExpiresAt: new Date("2026-12-03T10:01:00.000Z"),
      errorMessage: null,
    }],
    checkpoints: [],
    commands: [],
  };
  const afterExpired = overlayRuntimeInstance(waitingProjection, expiredRunningRuntime);
  assert.equal(afterExpired.status, "waiting_approval");
  assert.equal(afterExpired.requiresUserAction, true);
  assert.equal(afterExpired.workerHealth.derivedState, "auto_recovering");
  assert.equal(afterExpired.workerHealth.nextAction, "recover_stale_command");

  // Mismatched runId and stale updatedAt remain blocked.
  const mismatched = overlayRuntimeInstance(
    { ...waitingProjection, status: "running", requiresUserAction: false },
    { ...expiredRunningRuntime, runId: "run-old", status: "completed", updatedAt: new Date("2026-11-01T00:00:00.000Z"), executions: [] },
  );
  assert.equal(mismatched.status, "running");
  assert.equal(mismatched.runId, "run-new");

  // loadPersistentDirectorRuntimeProjection: no-run terminal task returns null; pendingManualRecovery ignores queued command.
  const originals = {
    runFindUnique: prisma.directorRun.findUnique,
    commandFindFirst: prisma.directorRunCommand.findFirst,
    runtimeFindFirst: prisma.directorRuntimeInstance.findFirst,
    taskFindUnique: prisma.novelWorkflowTask.findUnique,
    getTaskUsage: directorUsageTelemetryQueryService.getTaskUsage,
  };
  try {
    prisma.directorRun.findUnique = async () => null;
    prisma.directorRunCommand.findFirst = async () => null;
    prisma.directorRuntimeInstance.findFirst = async () => expiredRunningRuntime;
    prisma.novelWorkflowTask.findUnique = async () => ({ status: "cancelled", pendingManualRecovery: false, seedPayloadJson: null });
    assert.equal(await loadPersistentDirectorRuntimeProjection("task-cancelled"), null);

    prisma.directorRun.findUnique = async () => ({
      id: "task-paused",
      novelId: null,
      entrypoint: "candidate_generation",
      policyJson: null,
      lastWorkspaceAnalysisJson: null,
      updatedAt: new Date("2026-12-03T10:00:00.000Z"),
      steps: [{
        idempotencyKey: "k1",
        nodeKey: "candidate_generation",
        label: "生成书级候选",
        status: "failed",
        targetType: "global",
        targetId: "global",
        startedAt: new Date("2026-12-03T09:59:00.000Z"),
        finishedAt: new Date("2026-12-03T10:00:00.000Z"),
        error: "需要手动恢复",
        policyDecisionJson: null,
      }],
      events: [],
    });
    prisma.directorRunCommand.findFirst = async () => ({
      id: "cmd-queued",
      commandType: "continue",
      status: "queued",
      updatedAt: new Date("2026-12-03T10:05:00.000Z"),
    });
    prisma.directorRuntimeInstance.findFirst = async () => null;
    prisma.novelWorkflowTask.findUnique = async () => ({ status: "queued", pendingManualRecovery: true, seedPayloadJson: null });
    directorUsageTelemetryQueryService.getTaskUsage = async () => ({ summary: null, recentUsage: [], stepUsage: [], promptUsage: [] });

    const pausedProjection = await loadPersistentDirectorRuntimeProjection("task-paused");
    assert.notEqual(pausedProjection.status, "running", "pendingManualRecovery task must not be projected as running");
  } finally {
    prisma.directorRun.findUnique = originals.runFindUnique;
    prisma.directorRunCommand.findFirst = originals.commandFindFirst;
    prisma.directorRuntimeInstance.findFirst = originals.runtimeFindFirst;
    prisma.novelWorkflowTask.findUnique = originals.taskFindUnique;
    directorUsageTelemetryQueryService.getTaskUsage = originals.getTaskUsage;
  }
});

test("A5: BatchContextCache source is removed with zero runtime imports and fetchNovelContextRow reads fresh mutations", async () => {
  const srcRoot = path.resolve(__dirname, "..", "src");
  const legacyCacheSrc = path.join(srcRoot, "services", "novel", "runtime", "BatchContextCache.ts");
  assert.equal(fs.existsSync(legacyCacheSrc), false, "BatchContextCache.ts should be removed");

  function walkTs(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkTs(full, out);
      else if (entry.name.endsWith(".ts")) out.push(full);
    }
    return out;
  }
  const offenders = walkTs(srcRoot).filter((file) => fs.readFileSync(file, "utf8").includes("BatchContextCache"));
  assert.deepEqual(offenders, [], "No server/src TS file may reference BatchContextCache");

  const originalFindUnique = prisma.novel.findUnique;
  let version = 1;
  prisma.novel.findUnique = async ({ where }) => ({
    id: where.id,
    characters: [{ id: "char-1", name: version === 1 ? "林川" : "林泽" }],
  });
  try {
    const first = await fetchNovelContextRow("novel-1");
    version = 2;
    const second = await fetchNovelContextRow("novel-1");
    assert.equal(first.characters[0].name, "林川");
    assert.equal(second.characters[0].name, "林泽");
  } finally {
    prisma.novel.findUnique = originalFindUnique;
  }
});

test("A7: autoReview=false finalizes timeline before approval, blocks approval on checkpointWritten=false, and checkpoint store propagates real DB errors", async () => {
  const sequence = [];
  let checkpointWritten = true;
  const adapter = new ChapterPipelineRuntimeAdapter({
    streamOrchestrator: {
      async prepareRuntimeChapter() {
        return {
          request: { provider: "deepseek", model: "deepseek-chat" },
          assembled: {
            novel: { id: "novel-1", title: "测试小说" },
            chapter: { id: "chapter-1", title: "第一章", order: 1, content: null, expectation: null },
            contextPackage: { chapter: { id: "chapter-1", order: 1 } },
          },
        };
      },
      async generateDraftFromWriter() {
        sequence.push("writer");
        return { content: "跳过审校但仍需时间线定稿的正文。" };
      },
      async markChapterStatus(_chapterId, status) {
        sequence.push(`status:${status}`);
      },
    },
    artifactSyncService: {
      async saveDraftAndArtifacts(_novelId, _chapterId, _content, state) {
        sequence.push(`save:${state}`);
      },
      async syncChapterArtifacts() {
        sequence.push("syncArtifacts");
      },
    },
    contentFinalizationService: {
      async finalizeChapterContent() {
        throw new Error("autoReview=false should not invoke acceptance review");
      },
    },
    timelineFinalizer: {
      async finalizeCurrentContent(input) {
        sequence.push(`timeline:${input.mode}:${input.sourceStage}`);
        return { checkpointWritten };
      },
    },
    lifecycleService: {
      async markGenerationState(_chapterId, state, options) {
        sequence.push(`generationState:${state}:${options?.expectedContent}`);
      },
    },
    async ensureNovelCharacters() {},
  });

  const result = await adapter.runPipelineChapter("novel-1", "chapter-1", { autoReview: false });
  assert.equal(result.reviewExecuted, false);
  assert.equal(result.pass, true);
  assert.deepEqual(sequence, [
    "status:generating",
    "writer",
    "save:drafted",
    "timeline:stable:chapter_pipeline_without_review",
    "syncArtifacts",
    "generationState:approved:跳过审校但仍需时间线定稿的正文。",
  ]);

  sequence.length = 0;
  checkpointWritten = false;
  await assert.rejects(
    () => adapter.runPipelineChapter("novel-1", "chapter-1", { autoReview: false }),
    /Chapter timeline finalization is still running/,
  );
  assert.equal(sequence.some((entry) => entry.startsWith("generationState:approved")), false);

  const originalCreate = prisma.chapterArtifactSyncCheckpoint.create;
  prisma.chapterArtifactSyncCheckpoint.create = async () => {
    throw new Error("database connection lost");
  };
  try {
    const store = new TimelineFinalizationCheckpointStore();
    await assert.rejects(
      () => store.claimCheckpoint({
        novelId: "novel-1",
        chapterId: "chapter-1",
        contentHash: "hash-1",
        syncMode: "stable",
        sourceStage: "chapter_pipeline_without_review",
        metadata: {},
      }),
      /database connection lost/,
    );
  } finally {
    prisma.chapterArtifactSyncCheckpoint.create = originalCreate;
  }
});

test("A8+P1.1: 150-chapter synthetic snapshot boundary isolates future chapters and paginates past 50+ stale snapshots", async () => {
  const rows = [];
  for (let order = 1; order <= 150; order += 1) {
    const content = `第${order}章正文`;
    rows.push({
      id: `snap-${String(order).padStart(3, "0")}`,
      novelId: "novel-150",
      sourceContentHash: order >= 61 && order <= 120
        ? buildContentHash(`已过期的第${order}章旧正文`)
        : buildContentHash(content),
      sourceChapter: { order, content },
      createdAt: new Date(order * 1000),
    });
  }

  const queries = [];
  const matchesOrCursor = (row, orClauses) => {
    if (!Array.isArray(orClauses)) return true;
    return orClauses.some((clause) => {
      const ltOrder = clause.sourceChapter?.is?.order?.lt;
      if (typeof ltOrder === "number") return row.sourceChapter.order < ltOrder;
      if (Array.isArray(clause.AND)) {
        return clause.AND.every((cond) => {
          if (cond.sourceChapter?.is?.order !== undefined) return row.sourceChapter.order === cond.sourceChapter.is.order;
          if (cond.createdAt?.lt instanceof Date) return row.createdAt.getTime() < cond.createdAt.lt.getTime();
          if (cond.createdAt instanceof Date) return row.createdAt.getTime() === cond.createdAt.getTime();
          if (cond.id?.lt !== undefined) return row.id < cond.id.lt;
          return true;
        });
      }
      return false;
    });
  };
  const fakePrisma = {
    storyStateSnapshot: {
      async findMany(query) {
        queries.push(query);
        const boundary = query.where.sourceChapter?.is?.order?.lt;
        return rows
          .filter((row) => row.novelId === query.where.novelId)
          .filter((row) => boundary === undefined || row.sourceChapter.order < boundary)
          .filter((row) => matchesOrCursor(row, query.where.OR))
          .sort((left, right) => (
            right.sourceChapter.order - left.sourceChapter.order
            || right.createdAt.getTime() - left.createdAt.getTime()
            || right.id.localeCompare(left.id)
          ))
          .slice(0, query.take);
      },
      async findUnique(query) {
        return rows.find((row) => row.id === query.where.id) ?? null;
      },
    },
  };

  const persistencePath = require.resolve("../dist/services/novel/artifacts/persistence.js");
  const selectorPath = require.resolve("../dist/services/state/infrastructure/TrustedSnapshotSelector.js");
  const stateServicePath = require.resolve("../dist/services/state/StateService.js");
  const savedPersistence = require.cache[persistencePath];
  const savedSelector = require.cache[selectorPath];
  const savedStateService = require.cache[stateServicePath];

  try {
    require.cache[persistencePath] = {
      id: persistencePath,
      filename: persistencePath,
      loaded: true,
      exports: { artifactPrisma: fakePrisma, buildContentHash },
    };
    delete require.cache[selectorPath];
    delete require.cache[stateServicePath];
    const { StateService } = require(stateServicePath);
    const service = new StateService();

    const before60 = await service.getLatestSnapshotBeforeChapter("novel-150", 60);
    assert.equal(before60?.id, "snap-059");

    // 60 consecutive stale snapshots (61..120) must paginate past page 1 and recover snap-060.
    const before121 = await service.getLatestSnapshotBeforeChapter("novel-150", 121);
    assert.equal(before121?.id, "snap-060");
    assert.ok(queries.length >= 3, "selector must issue paginated scan queries across 60 stale rows");
  } finally {
    if (savedPersistence) require.cache[persistencePath] = savedPersistence;
    else delete require.cache[persistencePath];
    if (savedSelector) require.cache[selectorPath] = savedSelector;
    else delete require.cache[selectorPath];
    if (savedStateService) require.cache[stateServicePath] = savedStateService;
    else delete require.cache[stateServicePath];
  }
});

test("P0-1 + P1-6 + P1-7 + P1-8 + P1-9: rejected patch never writes prose, batch recovery honors core barrier, paused/expired projections stay safe, and unclaimed timeline errors do not clobber active owners", async () => {
  // P0-1: rejecting apply_chapter_patch returns no write fallback.
  const rejectedFallback = buildAlternativePathFromRejectedApproval({
    goal: "修改第20章",
    context: { contextMode: "novel", novelId: "novel-1" },
    plannedActions: [{
      agent: "Writer",
      reasoning: "replace chapter",
      calls: [{
        tool: "apply_chapter_patch",
        reason: "full replace",
        idempotencyKey: "k-patch",
        input: {
          novelId: "novel-1",
          chapterId: "chapter-20",
          mode: "full_replace",
          content: "被拒绝的 AI 改写稿",
          expectedContent: "原文 A",
        },
      }],
    }],
  }, "作者拒绝");
  assert.deepEqual(rejectedFallback, []);

  // P1-6: startResumeAllRecoveryCandidates & resumeAllRecoveryCandidates reject when core startup failed.
  const failedCoreService = new RecoveryTaskService(
    undefined,
    undefined,
    undefined,
    undefined,
    {
      async markPendingBookAnalysesForManualRecovery() {},
      async markPendingImageTasksForManualRecovery() {},
      async markPendingAutoDirectorTasksForManualRecovery() {
        throw new Error("core boot error");
      },
      async markPendingPipelineJobsForManualRecovery() {},
      async markPendingStyleTasksForManualRecovery() {},
    },
  );
  await assert.rejects(() => failedCoreService.initializeCorePendingRecoveries(), /core boot error/);
  await assert.rejects(() => failedCoreService.startResumeAllRecoveryCandidates(), /core boot error/);
  await assert.rejects(() => failedCoreService.resumeAllRecoveryCandidates(), /core boot error/);

  // P1-7 & P1-8: expired active command does not override waiting_approval; pendingManualRecovery stays recovering/waiting_approval.
  const originals = {
    runFindUnique: prisma.directorRun.findUnique,
    commandFindFirst: prisma.directorRunCommand.findFirst,
    runtimeFindFirst: prisma.directorRuntimeInstance.findFirst,
    taskFindUnique: prisma.novelWorkflowTask.findUnique,
    getTaskUsage: directorUsageTelemetryQueryService.getTaskUsage,
  };
  try {
    prisma.directorRun.findUnique = async () => ({
      id: "task-wait",
      novelId: null,
      entrypoint: "candidate_generation",
      policyJson: null,
      lastWorkspaceAnalysisJson: null,
      updatedAt: new Date("2026-12-03T10:00:00.000Z"),
      steps: [{
        idempotencyKey: "k-run",
        nodeKey: "candidate_generation",
        label: "生成书级候选",
        status: "running",
        targetType: "global",
        targetId: "global",
        startedAt: new Date("2026-12-03T09:59:00.000Z"),
        finishedAt: null,
        error: null,
        policyDecisionJson: null,
      }],
      events: [],
    });
    prisma.directorRunCommand.findFirst = async () => ({
      id: "cmd-expired",
      commandType: "continue",
      status: "running",
      leaseExpiresAt: new Date("2026-12-03T09:00:00.000Z"),
      updatedAt: new Date("2026-12-03T10:05:00.000Z"),
    });
    prisma.directorRuntimeInstance.findFirst = async () => null;
    prisma.novelWorkflowTask.findUnique = async () => ({
      status: "queued",
      pendingManualRecovery: true,
      seedPayloadJson: null,
    });
    directorUsageTelemetryQueryService.getTaskUsage = async () => ({
      summary: null,
      recentUsage: [],
      stepUsage: [],
      promptUsage: [],
    });

    const pausedWithRunningStep = await loadPersistentDirectorRuntimeProjection("task-wait");
    assert.equal(pausedWithRunningStep.status, "waiting_approval");
    assert.equal(pausedWithRunningStep.requiresUserAction, true);

    // Dashboard view prioritizes pendingManualRecovery over queued_waiting_worker.
    const view = buildDirectorDashboardView({
      task: {
        id: "task-wait",
        novelId: "novel-1",
        status: "queued",
        pendingManualRecovery: true,
        currentStage: "chapter_execution",
        currentItemKey: null,
        currentItemLabel: null,
        checkpointType: null,
        checkpointSummary: null,
        lastError: null,
      },
      projection: pausedWithRunningStep,
      displayState: {
        stageKey: "chapter_execution",
        stageLabel: "章节执行",
        stepIndex: 1,
        totalSteps: 5,
        steps: [],
        headline: "等待恢复",
        description: "任务等待手动恢复",
        progressPercent: 20,
        currentAction: null,
      },
      workerHealth: {
        derivedState: "queued_waiting_worker",
        nextAction: "wait_for_worker",
      },
    });
    assert.equal(view.mode, "recovering");
  } finally {
    prisma.directorRun.findUnique = originals.runFindUnique;
    prisma.directorRunCommand.findFirst = originals.commandFindFirst;
    prisma.directorRuntimeInstance.findFirst = originals.runtimeFindFirst;
    prisma.novelWorkflowTask.findUnique = originals.taskFindUnique;
    directorUsageTelemetryQueryService.getTaskUsage = originals.getTaskUsage;
  }

  // P1-9: claimCheckpoint error before ownership is acquired must NOT mark an existing running checkpoint as failed.
  const timelineService = new ChapterTimelineFinalizationService();
  let markFailedCalls = 0;
  timelineService.checkpoints = {
    async findCurrentFinalizationMode() { return null; },
    async claimCheckpoint() { throw new Error("transient sqlite busy during claim"); },
    async markCheckpointFailed() { markFailedCalls += 1; },
  };
  await assert.rejects(
    () => timelineService.finalizeCurrentContent({
      novelId: "novel-1",
      chapterId: "chapter-1",
      content: "有效正文内容",
      contextPackage: { chapter: { id: "chapter-1", order: 1, title: "第一章" }, timelineContext: {} },
      sourceStage: "chapter_pipeline_without_review",
    }),
    /transient sqlite busy during claim/,
  );
  assert.equal(markFailedCalls, 0, "unclaimed error must never mark another owner's running checkpoint failed");
});
