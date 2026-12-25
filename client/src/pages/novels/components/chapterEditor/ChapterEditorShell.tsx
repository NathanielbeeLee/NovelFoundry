import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type {
  ChapterSaveConflict,
  ChapterEditorDiagnosticCard,
  ChapterEditorOperation,
  ChapterEditorRecommendedTask,
  ChapterEditorRevisionScope,
  ChapterEditorTargetRange,
  ChapterEditorConsequenceAdoptRequest,
} from "@novelfoundry/shared/types/novel";
import { adoptChapterConsequenceCandidate, createNovelSnapshot, previewChapterAiRevision, setChapterProseLock, updateNovelChapter } from "@/api/novel";
import { getChapterSaveConflict, isChapterProseLockedError } from "@/api/novel/chapters";
import ChapterSaveConflictPanel from "./ChapterSaveConflictPanel";
import { queryKeys } from "@/api/queryKeys";
import { toast } from "@/components/ui/toast";
import { useLLMStore } from "@/store/llmStore";
import ChapterEditorDirectorPanel from "./ChapterEditorDirectorPanel";
import ChapterEditorSidebar from "./ChapterEditorSidebar";
import ChapterSyncDiagnosticsPanel from "./syncDiagnostics/ChapterSyncDiagnosticsPanel";
import ChapterEditorLayout, { type ChapterEditorPanel } from "./ChapterEditorLayout";
import ChapterTextEditor from "./ChapterTextEditor";
import { useCandidateConsequences } from "./consequences/useCandidateConsequences";
import { ChapterRecoveryPanel, useChapterRecovery, type ChapterRecoveryRecord } from "./recovery";
import SelectionAIFloatingToolbar from "./SelectionAIFloatingToolbar";
import type {
  ChapterEditorSelectionRange,
  ChapterEditorSessionState,
  ChapterEditorShellProps,
  SelectionToolbarPosition,
} from "./chapterEditorTypes";
import {
  CHAPTER_EDITOR_OPERATION_LABELS,
  applyCandidateToContent,
  buildAiRevisionRequest,
  countEditorWords,
  getSaveStatusLabel,
  normalizeChapterContent,
} from "./chapterEditorUtils";

import {
  acknowledgeChapterSave,
  createChapterDraft,
  editChapterDraft,
  receiveChapterContent,
  resolveChapterConflict,
} from "./domain/chapterDraft";
import { resolveChapterEditorReadGuard } from "./domain/chapterLoadGuard";

const EMPTY_SESSION: ChapterEditorSessionState = {
  sessionId: "",
  scope: "selection",
  targetRange: {
    from: 0,
    to: 0,
    text: "",
  },
  candidates: [],
  activeCandidateId: null,
  status: "idle",
  viewMode: "block",
};

function toSelectionFromRange(
  content: string,
  range?: Pick<ChapterEditorTargetRange, "from" | "to"> | null,
): ChapterEditorSelectionRange | null {
  if (!range) {
    return null;
  }
  if (range.from < 0 || range.to <= range.from || range.to > content.length) {
    return null;
  }
  const text = content.slice(range.from, range.to);
  if (!text.trim()) {
    return null;
  }
  return {
    from: range.from,
    to: range.to,
    text,
  };
}

export default function ChapterEditorShell(props: ChapterEditorShellProps) {
  const {
    novelId,
    chapter,
    chapterLoadError,
    onReloadChapter,
    workspace,
    workspaceStatus,
    onBack,
    onOpenVersionHistory,
  } = props;
  const readGuard = useMemo(
    () => resolveChapterEditorReadGuard({ chapter, chapterLoadError }),
    [chapter, chapterLoadError],
  );
  const isLoadBlocked = readGuard.blocked;
  const safeChapterContent = typeof chapter?.content === "string" ? chapter.content : "";
  const llm = useLLMStore();
  const queryClient = useQueryClient();
  const lastPreviewRequestRef = useRef<ReturnType<typeof buildAiRevisionRequest> | null>(null);
  const normalizedChapterContent = useMemo(() => normalizeChapterContent(safeChapterContent), [safeChapterContent]);

  const [draft, setDraft] = useState(() => createChapterDraft(normalizedChapterContent, typeof chapter?.content === "string" ? chapter.content : null));
  const { content: contentDraft, savedContent, status: saveStatus } = draft;
  const recovery = useChapterRecovery(novelId, chapter?.id, draft);
  const [saveConflict, setSaveConflict] = useState<ChapterSaveConflict | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const [selection, setSelection] = useState<ChapterEditorSelectionRange | null>(null);
  const [selectionToolbarPosition, setSelectionToolbarPosition] = useState<SelectionToolbarPosition | null>(null);
  const [session, setSession] = useState<ChapterEditorSessionState>(EMPTY_SESSION);
  const [revisionScope, setRevisionScope] = useState<ChapterEditorRevisionScope>("selection");
  const [revisionInstruction, setRevisionInstruction] = useState("");
  const [selectedDiagnosticId, setSelectedDiagnosticId] = useState<string | null>(null);
  const [activePanel, setActivePanel] = useState<ChapterEditorPanel>(null);

  useEffect(() => {
    if (saveConflict) return;
    const next = receiveChapterContent(
      draft,
      normalizedChapterContent,
      normalizeChapterContent(draft.savedContent) === normalizedChapterContent,
      chapter?.content ?? null,
    );
    if (next === draft) return;
    setDraft(next);
    if (next.content === draft.content) return;
    setSelection(null);
    setSelectionToolbarPosition(null);
    setSession(EMPTY_SESSION);
    setRevisionInstruction("");
    setRevisionScope("selection");
    lastPreviewRequestRef.current = null;
  }, [draft, normalizedChapterContent, chapter?.content, saveConflict]);

  useEffect(() => {
    if (!workspace) {
      setSelectedDiagnosticId(null);
      return;
    }
    if (selectedDiagnosticId && !workspace.diagnosticCards.some((card) => card.id === selectedDiagnosticId)) {
      setSelectedDiagnosticId(null);
    }
  }, [selectedDiagnosticId, workspace]);

  const isDirty = contentDraft !== savedContent;
  const isProseLocked = Boolean(chapter?.proseLocked);
  const wordCount = useMemo(() => countEditorWords(contentDraft), [contentDraft]);
  const activeCandidate = useMemo(
    () => session.candidates?.find((candidate) => candidate.id === session.activeCandidateId) ?? null,
    [session.activeCandidateId, session.candidates],
  );
  const selectedDiagnosticCard = useMemo(
    () => workspace?.diagnosticCards.find((card) => card.id === selectedDiagnosticId) ?? null,
    [selectedDiagnosticId, workspace],
  );
  const consequenceRequest = useMemo(() => session.status === "ready" && session.sessionId && session.targetRange && activeCandidate ? {
    sessionId: session.sessionId,
    candidate: { id: activeCandidate.id, content: activeCandidate.content },
    contentSnapshot: contentDraft,
    expectedContent: draft.sourceContent,
    targetRange: session.targetRange,
    provider: llm.provider,
    model: llm.model,
  } : null, [session.status, session.sessionId, session.targetRange, activeCandidate, contentDraft, draft.sourceContent, llm.provider, llm.model]);
  const consequences = useCandidateConsequences(novelId, chapter?.id, consequenceRequest);
  const selectedDiagnosticSelection = useMemo(
    () => toSelectionFromRange(contentDraft, selectedDiagnosticCard?.anchorRange ?? null),
    [contentDraft, selectedDiagnosticCard?.anchorRange],
  );
  const recommendedTaskSelection = useMemo(
    () => toSelectionFromRange(contentDraft, workspace?.recommendedTask?.anchorRange ?? null),
    [contentDraft, workspace?.recommendedTask?.anchorRange],
  );

  const invalidateChapterQueries = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.novels.detail(novelId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.novels.chapterEditorWorkspace(novelId, chapter?.id ?? "none") }),
      queryClient.invalidateQueries({ queryKey: queryKeys.novels.chapterSyncDiagnostics(novelId, chapter?.id ?? "none") }),
      queryClient.invalidateQueries({ queryKey: queryKeys.novels.snapshots(novelId) }),
      chapter?.id
        ? queryClient.invalidateQueries({ queryKey: queryKeys.novels.chapterPlan(novelId, chapter.id) })
        : Promise.resolve(),
      chapter?.id
        ? queryClient.invalidateQueries({ queryKey: queryKeys.novels.chapterAuditReports(novelId, chapter.id) })
        : Promise.resolve(),
      queryClient.invalidateQueries({ queryKey: queryKeys.novels.latestStateSnapshot(novelId) }),
    ]);
  };

  const saveMutation = useMutation({
    mutationFn: async (write: { content: string; expectedContent: string | null; recovery: ChapterRecoveryRecord | null }) => {
      if (!chapter) {
        throw new Error("当前未选中章节。");
      }
      return updateNovelChapter(novelId, chapter.id, { content: write.content, expectedContent: write.expectedContent });
    },
    onMutate: () => {
      setDraft((current) => ({ ...current, status: "saving" }));
    },
    onSuccess: async (_response, write) => {
      recovery.acknowledge(write.recovery, write.content, write.expectedContent);
      if (mountedRef.current) setDraft((current) => acknowledgeChapterSave(current, write.content));
      await invalidateChapterQueries();
      if (mountedRef.current) toast.success("章节正文已保存。");
    },
    onError: (error) => {
      if (!mountedRef.current) return;
      setDraft((current) => ({ ...current, status: "error" }));
      const conflict = getChapterSaveConflict(error);
      setSaveConflict(conflict);
      if (conflict) setActivePanel(null);
      if (isChapterProseLockedError(error)) void invalidateChapterQueries();
      toast.error(error instanceof Error ? error.message : "章节保存失败。");
    },
  });

  const proseLockMutation = useMutation({
    mutationFn: async (nextLocked: boolean) => {
      if (!chapter) throw new Error("当前未选中章节。");
      return setChapterProseLock(novelId, chapter.id, {
        proseLocked: nextLocked,
        expectedContent: draft.sourceContent,
      });
    },
    onSuccess: async (_response, nextLocked) => {
      if (mountedRef.current && nextLocked) {
        setSelection(null);
        setSelectionToolbarPosition(null);
        setSession(EMPTY_SESSION);
      }
      await invalidateChapterQueries();
      if (mountedRef.current) {
        toast.success(nextLocked ? "已锁定本章正文，AI 与自动流水线将跳过此章。" : "已解除正文锁定，可以继续编辑或使用 AI 修改。");
      }
    },
    onError: (error) => {
      if (!mountedRef.current) return;
      const conflict = getChapterSaveConflict(error);
      setSaveConflict(conflict);
      if (conflict) setActivePanel(null);
      toast.error(error instanceof Error ? error.message : "更新正文锁定状态失败。");
    },
  });

  const previewMutation = useMutation({
    mutationFn: async (request: ReturnType<typeof buildAiRevisionRequest>) => {
      if (!chapter) {
        throw new Error("当前未选中章节。");
      }
      return previewChapterAiRevision(novelId, chapter.id, request);
    },
    onMutate: (request) => {
      lastPreviewRequestRef.current = request;
      const label = request.source === "freeform"
        ? (request.scope === "chapter" ? "正在生成整章自然语言修正方案" : "正在按你的意见改写片段")
        : request.presetOperation
          ? `正在生成${CHAPTER_EDITOR_OPERATION_LABELS[request.presetOperation]}方案`
          : "正在生成修正方案";
      setSession((current) => ({
        ...current,
        status: "loading",
        requestLabel: label,
        customInstruction: request.instruction,
        scope: request.scope,
        targetRange: request.selection ?? {
          from: 0,
          to: contentDraft.length,
          text: contentDraft,
        },
        candidates: [],
        activeCandidateId: null,
        errorMessage: undefined,
      }));
    },
    onSuccess: (response) => {
      if (!mountedRef.current) return;
      const data = response.data;
      if (!data) {
        setSession((current) => ({
          ...current,
          status: "error",
          errorMessage: "AI 未返回改写结果，请重试。",
        }));
        return;
      }
      setSession((current) => ({
        ...data,
        status: "ready",
        viewMode: "block",
        requestLabel: current.requestLabel,
        errorMessage: undefined,
      }));
      setSelection(null);
      setSelectionToolbarPosition(null);
    },
    onError: (error) => {
      if (!mountedRef.current) return;
      setSession((current) => ({
        ...current,
        status: "error",
        errorMessage: error instanceof Error ? error.message : "AI 修正失败，请重试。",
      }));
    },
  });

  const acceptMutation = useMutation({
    mutationFn: async (write: { content: string; expectedContent: string | null; localBefore: string; consequence: ChapterEditorConsequenceAdoptRequest | null; recovery: ChapterRecoveryRecord | null }) => {
      if (!chapter || !activeCandidate || !session.targetRange) {
        throw new Error("当前没有可应用的候选版本。");
      }
      const label = `chapter-editor:${chapter.order}:${session.scope}:${Date.now()}`;
      const nextContent = write.content;
      if (write.consequence) {
        const response = await adoptChapterConsequenceCandidate(novelId, chapter.id, write.consequence);
        if (!response.data) throw new Error("候选采纳未返回保存结果，请刷新后核对。");
        return response.data.content ?? "";
      }
      await createNovelSnapshot(novelId, {
        triggerType: "manual",
        label,
      });
      await updateNovelChapter(novelId, chapter.id, {
        content: nextContent,
        expectedContent: write.expectedContent,
      });
      return nextContent;
    },
    onMutate: () => { setDraft((current) => ({ ...current, status: "saving" })); },
    onSuccess: async (nextContent, write) => {
      recovery.acknowledge(write.recovery, nextContent, write.expectedContent);
      if (mountedRef.current) {
        setDraft((current) => acknowledgeChapterSave({ ...current, content: current.content === write.localBefore ? nextContent : current.content }, nextContent));
        setSession(EMPTY_SESSION);
        setRevisionInstruction("");
      }
      await invalidateChapterQueries();
      if (mountedRef.current) toast.success("已应用候选版本，并创建 AI 修改前快照。");
    },
    onError: (error, write) => {
      if (!mountedRef.current) return;
      if (write.consequence) consequences.markStale();
      setDraft((current) => ({ ...current, status: "error" }));
      const conflict = getChapterSaveConflict(error);
      setSaveConflict(conflict);
      if (conflict) setActivePanel(null);
      if (isChapterProseLockedError(error)) void invalidateChapterQueries();
      toast.error(error instanceof Error ? error.message : "应用候选版本失败。");
    },
  });

  const previewPayload = session.status === "loading" && session.targetRange?.text
    ? {
      mode: "loading" as const,
      from: session.targetRange.from,
      to: session.targetRange.to,
      originalText: session.targetRange.text,
    }
    : session.status === "ready" && activeCandidate && session.targetRange
      ? {
        mode: session.viewMode,
        from: session.targetRange.from,
        to: session.targetRange.to,
        diffChunks: activeCandidate.diffChunks,
        originalText: session.targetRange.text,
        candidateText: activeCandidate.content,
      }
      : null;

  if (!chapter) {
    return (
      <div className="rounded-3xl border border-dashed border-border/70 bg-muted/10 p-10 text-center text-sm text-muted-foreground">
        请选择一个章节后开始编辑正文。
      </div>
    );
  }

  const getSelectionTarget = (
    overrideSelection?: ChapterEditorSelectionRange | null,
    task?: ChapterEditorRecommendedTask | null,
  ) => overrideSelection
    ?? selection
    ?? selectedDiagnosticSelection
    ?? toSelectionFromRange(contentDraft, task?.anchorRange ?? null)
    ?? recommendedTaskSelection
    ?? null;

  const runRevision = (
    source: "preset" | "freeform",
    scope: ChapterEditorRevisionScope,
    options?: {
      presetOperation?: ChapterEditorOperation;
      instruction?: string;
      selectionOverride?: ChapterEditorSelectionRange | null;
      task?: ChapterEditorRecommendedTask | null;
    },
  ) => {
    if (isProseLocked) {
      toast.error("本章正文已锁定，请先解锁后再发起 AI 修正。");
      return;
    }
    const resolvedSelection = scope === "selection"
      ? getSelectionTarget(options?.selectionOverride, options?.task)
      : null;

    if (scope === "selection" && !resolvedSelection) {
      toast.error("请先选中正文片段，或先从问题卡定位到对应片段。");
      return;
    }

    const request = buildAiRevisionRequest({
      source,
      scope,
      presetOperation: options?.presetOperation,
      instruction: options?.instruction,
      selection: resolvedSelection,
      content: contentDraft,
      provider: llm.provider,
      model: llm.model,
      temperature: llm.temperature,
    });
    setActivePanel("revision");
    previewMutation.mutate(request);
  };

  const handleRunOperation = (operation: ChapterEditorOperation, customInstruction?: string) => {
    runRevision(
      operation === "custom" ? "freeform" : "preset",
      "selection",
      {
        presetOperation: operation === "custom" ? undefined : operation,
        instruction: customInstruction,
        selectionOverride: selection,
      },
    );
  };

  const handleRegenerate = () => {
    if (!lastPreviewRequestRef.current) {
      return;
    }
    previewMutation.mutate(lastPreviewRequestRef.current);
  };

  const handleReject = () => {
    setSession(EMPTY_SESSION);
  };

  const handleFocusDiagnostic = (card: ChapterEditorDiagnosticCard) => {
    if (selectedDiagnosticId === card.id) {
      setSelectedDiagnosticId(null);
      return;
    }
    setSelectedDiagnosticId(card.id);
    setSelection(null);
    setSelectionToolbarPosition(null);
    setActivePanel(null);
  };

  const handleRunDiagnostic = (card: ChapterEditorDiagnosticCard) => {
    setSelectedDiagnosticId(card.id);
    runRevision("preset", card.recommendedScope, {
      presetOperation: card.recommendedAction,
      selectionOverride: toSelectionFromRange(contentDraft, card.anchorRange ?? null),
    });
  };

  const handleRunRecommended = () => {
    if (!workspace?.recommendedTask) {
      return;
    }
    runRevision("preset", workspace.recommendedTask.recommendedScope, {
      presetOperation: workspace.recommendedTask.recommendedAction,
      task: workspace.recommendedTask,
    });
  };

  const handleRunSelectedDiagnostic = () => {
    if (!selectedDiagnosticCard) {
      return;
    }
    handleRunDiagnostic(selectedDiagnosticCard);
  };

  const handleRunFreeform = () => {
    runRevision("freeform", revisionScope, {
      instruction: revisionInstruction.trim(),
    });
  };

  const currentTargetDescription = revisionScope === "chapter"
    ? "整章正文"
    : selection
      ? "你手动选中的正文片段"
      : selectedDiagnosticCard?.paragraphLabel
        ? `${selectedDiagnosticCard.paragraphLabel} 对应片段`
        : workspace?.recommendedTask?.paragraphLabel
          ? `${workspace.recommendedTask.paragraphLabel} 对应片段`
          : "尚未选中片段";
  const canRunSelectionRevision = Boolean(getSelectionTarget());
  const headerSaveLabel = getSaveStatusLabel(saveStatus, isDirty);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {isLoadBlocked && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          <span>{readGuard.reason ?? "章节正文读取失败，已锁定编辑与保存以保护原稿。"}</span>
          {onReloadChapter && (
            <button
              type="button"
              onClick={onReloadChapter}
              className="rounded-lg border border-destructive/40 bg-background px-3 py-1.5 text-xs font-medium text-destructive transition hover:bg-destructive/10"
            >
              重新读取
            </button>
          )}
        </div>
      )}
      <ChapterRecoveryPanel
        pending={recovery.pending} error={recovery.error} protected={recovery.protected}
        baseline={typeof chapter.content === "string" ? chapter.content : null} isDirty={isDirty}
        disabled={isLoadBlocked || isProseLocked || saveMutation.isPending || acceptMutation.isPending || session.status !== "idle"}
        onDiscard={recovery.discard}
        onRestore={(record) => {
          if (isProseLocked || isDirty || saveMutation.isPending || acceptMutation.isPending || session.status !== "idle") return;
          recovery.restore(record);
          setDraft(editChapterDraft(createChapterDraft(normalizeChapterContent(record.baseline ?? ""), record.baseline), record.content));
          setSaveConflict(record.baseline !== (chapter.content ?? null) ? {
            code: "CHAPTER_CONTENT_CONFLICT", chapterId: chapter.id,
            currentContent: chapter.content ?? null, updatedAt: chapter.updatedAt,
          } : null);
          setSelection(null);
          setSelectionToolbarPosition(null);
          setSession(EMPTY_SESSION);
          lastPreviewRequestRef.current = null;
        }}
      />
      {saveConflict && <ChapterSaveConflictPanel
        localContent={contentDraft}
        conflict={saveConflict}
        onResolve={(keepLocal) => {
          if (!keepLocal) recovery.discardCurrent();
          setDraft((current) => resolveChapterConflict(current,
            normalizeChapterContent(saveConflict.currentContent ?? ""), saveConflict.currentContent, keepLocal));
          setSaveConflict(null);
          setSession(EMPTY_SESSION);
          setSelection(null);
          setSelectionToolbarPosition(null);
          lastPreviewRequestRef.current = null;
        }}
      />}
      <ChapterEditorLayout
        chapterOrder={chapter.order}
        chapterTitle={chapter.title?.trim() || "未命名章节"}
        wordCount={wordCount}
        openIssueCount={workspace?.chapterMeta.openIssueCount ?? null}
        saveStatusLabel={headerSaveLabel}
        isDirty={isDirty}
        isSaving={saveMutation.isPending || acceptMutation.isPending}
        saveBlocked={isLoadBlocked || Boolean(saveConflict)}
        proseLocked={isProseLocked}
        isTogglingProseLock={proseLockMutation.isPending}
        proseLockDisabled={isLoadBlocked || saveMutation.isPending || acceptMutation.isPending || Boolean(saveConflict) || (!isProseLocked && isDirty)}
        onToggleProseLock={() => {
          if (isLoadBlocked) return;
          if (!isProseLocked && isDirty) {
            toast.error("请先保存当前正文改动后再锁定正文。");
            return;
          }
          proseLockMutation.mutate(!isProseLocked);
        }}
        revisionStatus={session.status}
        activePanel={activePanel}
        onActivePanelChange={setActivePanel}
        onBack={onBack}
        onOpenVersionHistory={onOpenVersionHistory}
        onSave={() => {
          if (!isLoadBlocked && !isProseLocked && !saveConflict && !saveMutation.isPending && !acceptMutation.isPending) {
            saveMutation.mutate({ content: contentDraft, expectedContent: draft.sourceContent, recovery: recovery.beginSave() });
          }
        }}
        context={<ChapterEditorSidebar
          syncDiagnostics={<ChapterSyncDiagnosticsPanel
            novelId={novelId}
            chapterId={chapter.id}
            chapterUpdatedAt={chapter.updatedAt}
            isDirty={isDirty}
            hasSaveConflict={Boolean(saveConflict)}
            isSaving={saveMutation.isPending || acceptMutation.isPending}
          />}
          workspace={workspace}
          workspaceStatus={workspaceStatus}
          selectedDiagnosticId={selectedDiagnosticId}
          onFocusDiagnostic={handleFocusDiagnostic}
          onRunDiagnostic={handleRunDiagnostic}
        />}
        revision={<ChapterEditorDirectorPanel
          workspace={workspace}
          workspaceStatus={workspaceStatus}
          selectedDiagnosticCard={selectedDiagnosticCard}
          session={session}
          activeCandidate={activeCandidate}
          revisionScope={revisionScope}
          revisionInstruction={revisionInstruction}
          canRunSelectionRevision={canRunSelectionRevision}
          currentTargetDescription={currentTargetDescription}
          isGenerating={previewMutation.isPending}
          isApplying={acceptMutation.isPending}
          proseLocked={isProseLocked}
          applyBlocked={isLoadBlocked || isProseLocked || saveMutation.isPending || Boolean(saveConflict)}
          acceptBlocked={isLoadBlocked || isProseLocked || consequences.applyBlocked}
          consequences={{
            status: consequences.status, report: consequences.report, error: consequences.error,
            onAssess: () => { void consequences.assess(); }, onCancel: consequences.cancel,
            disabled: isLoadBlocked || isProseLocked || saveMutation.isPending || acceptMutation.isPending || Boolean(saveConflict),
          }}
          onInstructionChange={setRevisionInstruction}
          onScopeChange={setRevisionScope}
          onRunRecommended={handleRunRecommended}
          onRunSelectedDiagnostic={handleRunSelectedDiagnostic}
          onRunFreeform={handleRunFreeform}
          onSelectCandidate={(candidateId) => setSession((current) => ({ ...current, activeCandidateId: candidateId }))}
          onChangeViewMode={(mode) => setSession((current) => ({ ...current, viewMode: mode }))}
          onAccept={() => {
            if (isLoadBlocked || isProseLocked || saveConflict || saveMutation.isPending || acceptMutation.isPending || !activeCandidate || !session.targetRange) return;
            try {
              acceptMutation.mutate({
                content: applyCandidateToContent(contentDraft, session.targetRange, activeCandidate.content),
                localBefore: contentDraft,
                expectedContent: draft.sourceContent,
                consequence: consequences.adoptionRequest(),
                recovery: recovery.beginSave(),
              });
            } catch (error) { toast.error(error instanceof Error ? error.message : "请重新评估后采纳。"); }
          }}
          onReject={handleReject}
          onRegenerate={handleRegenerate}
        />}
      >
        <ChapterTextEditor
          value={contentDraft}
          readOnly={isLoadBlocked || isProseLocked || session.status !== "idle" || acceptMutation.isPending}
          onChange={(next) => {
            if (isLoadBlocked || isProseLocked) return;
            recovery.capture(editChapterDraft(draft, next));
            setDraft((current) => editChapterDraft(current, next));
          }}
          onSelectionChange={(nextSelection, position) => {
            setSelection(nextSelection);
            setSelectionToolbarPosition(position);
            if (nextSelection) {
              setSelectedDiagnosticId(null);
            }
          }}
          preview={previewPayload}
          focusRange={session.status === "idle"
            ? selection
              ? { from: selection.from, to: selection.to }
              : selectedDiagnosticCard?.anchorRange ?? null
            : null}
        />
        <SelectionAIFloatingToolbar
          visible={Boolean(!isLoadBlocked && !isProseLocked && selection && session.status === "idle")}
          position={selectionToolbarPosition}
          disabled={previewMutation.isPending}
          onRunOperation={handleRunOperation}
        />
      </ChapterEditorLayout>
    </div>
  );
}
