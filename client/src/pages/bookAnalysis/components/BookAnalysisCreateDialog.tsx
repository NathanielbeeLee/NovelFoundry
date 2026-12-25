import { useQuery } from "@tanstack/react-query";
import {
  BOOK_ANALYSIS_PRESETS,
  BOOK_ANALYSIS_SECTIONS,
  DEFAULT_BOOK_ANALYSIS_BUDGET_TOKENS,
  type BookAnalysisPreflightPreset,
  type BookAnalysisPreset,
} from "@novelfoundry/shared/types/bookAnalysis";
import type { DocumentChapter, KnowledgeDocumentDetail, KnowledgeDocumentSummary } from "@novelfoundry/shared/types/knowledge";
import { preflightBookAnalysis } from "@/api/bookAnalysis";
import LLMSelector from "@/components/common/LLMSelector";
import SelectControl from "@/components/common/SelectControl";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AppDialogContent, Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import BookAnalysisSourceRangePicker from "./BookAnalysisSourceRangePicker";
import type { LLMConfigState } from "../bookAnalysis.types";
import type { BookAnalysisMode, BookAnalysisSourceRangeDraft, NovelOption } from "../hooks/bookAnalysisWorkspace.types";

interface BookAnalysisCreateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  analysisMode: BookAnalysisMode;
  selectedDocumentId: string;
  selectedVersionId: string;
  selectedDiagnosisNovelId: string;
  userFocusInstruction: string;
  selectedSourceRange: BookAnalysisSourceRangeDraft;
  budgetTokens: number | null;
  analysisPreset: BookAnalysisPreset;
  llmConfig: LLMConfigState;
  documentOptions: KnowledgeDocumentSummary[];
  versionOptions: KnowledgeDocumentDetail["versions"];
  sourceDocument?: KnowledgeDocumentDetail;
  sourceChapters: DocumentChapter[];
  sourceChaptersRequested: boolean;
  sourceChaptersLoading: boolean;
  sourceChaptersError: string;
  novelOptions: NovelOption[];
  createPending: boolean;
  createDiagnosisPending: boolean;
  onModeChange: (mode: BookAnalysisMode) => void;
  onSelectDocument: (documentId: string) => void;
  onSelectVersion: (versionId: string) => void;
  onSelectDiagnosisNovel: (novelId: string) => void;
  onUserFocusInstructionChange: (instruction: string) => void;
  onSourceRangeChange: (range: BookAnalysisSourceRangeDraft) => void;
  onBudgetTokensChange: (budgetTokens: number | null) => void;
  onRequestSourceChapters: () => void;
  onAnalysisPresetChange: (preset: BookAnalysisPreset) => void;
  onLlmConfigChange: (config: LLMConfigState) => void;
  onCreate: () => void;
  onCreateDiagnosis: () => void;
}

const FALLBACK_LEAF_CHARS = 10_000;

function formatCount(value: number): string {
  return new Intl.NumberFormat("zh-CN").format(value);
}

function getBookAnalysisScaleLabel(charCount: number): { label: string; tone: string } {
  if (charCount >= 500_000) {
    return { label: "百万字长篇", tone: "建议先拆黄金前 30 章快速看懂开篇与节奏，或按预估预算分阶段续跑。" };
  }
  if (charCount >= 120_000) {
    return { label: "中大型书籍", tone: "支持按安全分段与树状归并处理，可先用预检方案确认成本与预算。" };
  }
  return { label: "轻量体量", tone: "适合直接全本拆书，快速检查结构、人物与写法特征。" };
}

function getPresetSectionTitles(sectionKeys: readonly string[]): string {
  return sectionKeys
    .map((key) => BOOK_ANALYSIS_SECTIONS.find((section) => section.key === key)?.title)
    .filter((title): title is string => Boolean(title))
    .join("、");
}

export default function BookAnalysisCreateDialog(props: BookAnalysisCreateDialogProps) {
  const {
    open,
    onOpenChange,
    analysisMode,
    selectedDocumentId,
    selectedVersionId,
    selectedDiagnosisNovelId,
    userFocusInstruction,
    selectedSourceRange,
    budgetTokens,
    analysisPreset,
    llmConfig,
    documentOptions,
    versionOptions,
    sourceDocument,
    sourceChapters,
    sourceChaptersRequested,
    sourceChaptersLoading,
    sourceChaptersError,
    novelOptions,
    createPending,
    createDiagnosisPending,
    onModeChange,
    onSelectDocument,
    onSelectVersion,
    onSelectDiagnosisNovel,
    onUserFocusInstructionChange,
    onSourceRangeChange,
    onBudgetTokensChange,
    onRequestSourceChapters,
    onAnalysisPresetChange,
    onLlmConfigChange,
    onCreate,
    onCreateDiagnosis,
  } = props;

  const isDiagnosisMode = analysisMode === "diagnosis";
  const selectedPreset = BOOK_ANALYSIS_PRESETS.find((preset) => preset.key === analysisPreset) ?? BOOK_ANALYSIS_PRESETS[1];
  const selectedSourceVersion = sourceDocument?.versions.find((version) => version.id === selectedVersionId)
    ?? sourceDocument?.versions.find((version) => version.isActive)
    ?? sourceDocument?.versions[0];
  const sourceCharCount = selectedSourceVersion?.charCount ?? selectedSourceVersion?.content.length ?? 0;
  const sortedSourceChapters = [...sourceChapters].sort((a, b) => a.chapterIndex - b.chapterIndex);
  const rangeStartChapter = selectedSourceRange
    ? sortedSourceChapters.find((chapter) => chapter.chapterIndex === selectedSourceRange.startChapterIndex)
    : null;
  const rangeEndChapter = selectedSourceRange
    ? sortedSourceChapters.find((chapter) => chapter.chapterIndex === selectedSourceRange.endChapterIndex)
    : null;
  const selectedRangeCharCount = rangeStartChapter && rangeEndChapter
    ? Math.max(0, rangeEndChapter.endOffset - rangeStartChapter.startOffset)
    : sourceCharCount;

  const preflightQuery = useQuery({
    queryKey: [
      "book-analysis",
      "preflight",
      selectedDocumentId,
      selectedVersionId || "active",
      llmConfig.provider,
      llmConfig.model || "default",
      llmConfig.maxTokens ?? "default",
      selectedSourceRange ? `${selectedSourceRange.startChapterIndex}-${selectedSourceRange.endChapterIndex}` : "full",
      analysisPreset,
    ],
    queryFn: () =>
      preflightBookAnalysis({
        documentId: selectedDocumentId,
        versionId: selectedVersionId || undefined,
        provider: llmConfig.provider,
        model: llmConfig.model || undefined,
        maxTokens: llmConfig.maxTokens,
        sourceRange: selectedSourceRange ?? null,
        enabledSectionKeys: selectedPreset.sectionKeys,
      }),
    enabled: open && !isDiagnosisMode && Boolean(selectedDocumentId),
    staleTime: 30_000,
  });

  const preflight = preflightQuery.data?.data ?? null;
  const effectiveSourceCharCount = preflight
    ? preflight.selectedEstimate.scopeChars
    : (selectedSourceRange ? selectedRangeCharCount : sourceCharCount);
  const preflightRangeValid = Boolean(
    selectedSourceRange
    && preflight
    && preflight.detectedChapterCount > selectedSourceRange.endChapterIndex,
  );
  const sourceRangeValid = !selectedSourceRange
    || Boolean(rangeStartChapter && rangeEndChapter && selectedRangeCharCount > 0)
    || preflightRangeValid;
  const estimatedLeafCount = preflight
    ? preflight.selectedEstimate.leafCount
    : (effectiveSourceCharCount > 0 ? Math.max(1, Math.ceil(effectiveSourceCharCount / FALLBACK_LEAF_CHARS)) : 0);
  const estimatedLlmCalls = preflight
    ? preflight.selectedEstimate.estimatedTotalCalls
    : (estimatedLeafCount > 0 ? estimatedLeafCount + selectedPreset.sectionKeys.length : 0);
  const scale = getBookAnalysisScaleLabel(effectiveSourceCharCount);

  const applyPreflightPreset = (preset: BookAnalysisPreflightPreset) => {
    onAnalysisPresetChange(preset.id === "complete_full" ? "complete" : "standard");
    onBudgetTokensChange(preset.estimate.recommendedBudgetTokens);
    if (preset.sourceRange) {
      if (!sourceChaptersRequested) {
        onRequestSourceChapters();
      }
      onSourceRangeChange(preset.sourceRange);
    } else {
      onSourceRangeChange(null);
    }
  };

  const canSubmit = isDiagnosisMode
    ? Boolean(selectedDiagnosisNovelId) && !createDiagnosisPending
    : Boolean(selectedDocumentId) && sourceRangeValid && !createPending;
  const submitting = isDiagnosisMode ? createDiagnosisPending : createPending;
  const submitLabel = isDiagnosisMode
    ? (createDiagnosisPending ? "正在创建诊断..." : "创建诊断拆书")
    : (createPending ? "正在创建..." : "创建拆书");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <AppDialogContent
        title="新建拆书分析"
        description="选择文档与拆书范围，提交后会在右侧分析列表中出现新任务。"
        className="max-w-4xl"
        footer={
          <div className="flex w-full items-center justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
              取消
            </Button>
            <Button
              type="button"
              disabled={!canSubmit}
              onClick={isDiagnosisMode ? onCreateDiagnosis : onCreate}
            >
              {submitLabel}
            </Button>
          </div>
        }
      >
        <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-2 rounded-md border bg-muted/20 p-1">
              <Button
                type="button"
                size="sm"
                variant={analysisMode === "reference" ? "default" : "ghost"}
                onClick={() => onModeChange("reference")}
              >
                参考作品
              </Button>
              <Button
                type="button"
                size="sm"
                variant={isDiagnosisMode ? "default" : "ghost"}
                onClick={() => onModeChange("diagnosis")}
              >
                诊断稿子
              </Button>
            </div>

            {isDiagnosisMode ? (
              <div className="space-y-2">
                <div className="text-sm font-medium">要诊断的小说</div>
                <SelectControl
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                  value={selectedDiagnosisNovelId}
                  onChange={(event) => onSelectDiagnosisNovel(event.target.value)}
                >
                  <option value="">选择小说</option>
                  {novelOptions.map((novel) => (
                    <option key={novel.id} value={novel.id}>
                      {novel.title}
                    </option>
                  ))}
                </SelectControl>
                <div className="rounded-md border bg-muted/20 p-3 text-xs leading-5 text-muted-foreground">
                  系统会导出这本小说的当前章节正文，作为新的知识文档创建诊断拆书。
                </div>
              </div>
            ) : (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-2">
                    <div className="text-sm font-medium">知识文档</div>
                    <SelectControl
                      className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                      value={selectedDocumentId}
                      onChange={(event) => onSelectDocument(event.target.value)}
                    >
                      <option value="">选择文档</option>
                      {documentOptions.map((document) => (
                        <option key={document.id} value={document.id}>
                          {document.kind === "reference_novel" ? `[参考书] ${document.title}` : document.title}
                        </option>
                      ))}
                    </SelectControl>
                  </div>
                  <div className="space-y-2">
                    <div className="text-sm font-medium">文档版本</div>
                    <SelectControl
                      className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                      value={selectedVersionId}
                      onChange={(event) => onSelectVersion(event.target.value)}
                      disabled={!selectedDocumentId}
                    >
                      <option value="">使用当前激活版本</option>
                      {versionOptions.map((version) => (
                        <option key={version.id} value={version.id}>
                          v{version.versionNumber} {version.isActive ? "（当前）" : ""}
                        </option>
                      ))}
                    </SelectControl>
                  </div>
                </div>
                <BookAnalysisSourceRangePicker
                  selectedRange={selectedSourceRange}
                  sourceChapters={sourceChapters}
                  sourceCharCount={sourceCharCount}
                  sourceSelected={Boolean(selectedDocumentId)}
                  chaptersRequested={sourceChaptersRequested}
                  chaptersLoading={sourceChaptersLoading}
                  chaptersError={sourceChaptersError}
                  onRangeChange={onSourceRangeChange}
                  onRequestChapters={onRequestSourceChapters}
                />
              </>
            )}

            <div className="space-y-2">
              <div className="text-sm font-medium">模型</div>
              <LLMSelector
                value={llmConfig}
                onChange={(next) =>
                  onLlmConfigChange({
                    provider: next.provider,
                    model: next.model,
                    temperature: next.temperature ?? llmConfig.temperature,
                    maxTokens: next.maxTokens ?? llmConfig.maxTokens,
                  })
                }
                showParameters
              />
              <div className="grid gap-2 rounded-md border bg-muted/20 p-3 sm:grid-cols-[minmax(0,1fr)_180px] sm:items-center">
                <div>
                  <div className="text-sm font-medium">预算上限</div>
                  <div className="mt-1 text-xs leading-5 text-muted-foreground">
                    留空使用服务端默认值。剩余预算不足单次调用时会自动停机，已完成分段与小节会保留供续跑。
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Input
                    type="number"
                    min={1000}
                    max={10000000}
                    step={1000}
                    placeholder={DEFAULT_BOOK_ANALYSIS_BUDGET_TOKENS.toLocaleString("zh-CN")}
                    value={budgetTokens ?? ""}
                    onChange={(event) => {
                      if (!event.target.value) {
                        onBudgetTokensChange(null);
                        return;
                      }
                      const next = Number(event.target.value);
                      onBudgetTokensChange(Number.isFinite(next) ? Math.max(1000, Math.min(10000000, Math.floor(next))) : null);
                    }}
                    className="text-right font-mono tabular-nums"
                  />
                  <span className="shrink-0 text-xs text-muted-foreground">tokens</span>
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <div className="text-sm font-medium">分析维度</div>
              <div className="grid gap-2 sm:grid-cols-3">
                {BOOK_ANALYSIS_PRESETS.map((preset) => {
                  const selected = preset.key === analysisPreset;
                  return (
                    <button
                      key={preset.key}
                      type="button"
                      className={`rounded-md border p-3 text-left transition-colors ${
                        selected ? "border-primary bg-primary/5" : "hover:bg-muted/30"
                      }`}
                      onClick={() => onAnalysisPresetChange(preset.key)}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="text-sm font-medium">{preset.title}</div>
                        <div className="text-xs text-muted-foreground">{preset.sectionKeys.length} 项</div>
                      </div>
                      <div className="mt-1 text-xs leading-5 text-muted-foreground">{preset.summary}</div>
                      <div className="mt-2 text-xs leading-5 text-muted-foreground">
                        包含：{getPresetSectionTitles(preset.sectionKeys)}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-2">
              <div className="text-sm font-medium">本次拆书重点</div>
              <textarea
                className="min-h-[92px] w-full rounded-md border bg-background p-3 text-sm"
                value={userFocusInstruction}
                onChange={(event) => onUserFocusInstructionChange(event.target.value)}
                placeholder={isDiagnosisMode
                  ? "例如：重点检查前三章留存、主角动机清晰度或伏笔回收风险。"
                  : "例如：重点观察群像戏轮转、主角语言风格或付费爽点设计。"}
              />
            </div>
          </div>

          <aside className="space-y-3">
            <div className="rounded-md border border-warning/30 bg-warning/5 p-3 text-xs leading-5 text-foreground">
              {isDiagnosisMode
                ? "诊断会根据小说正文长度消耗模型 token。建议先确认需要检查的维度与预算上限。"
                : "下方预检结果不调用 AI、零费用实时估算。长篇参考书建议优先从黄金前 30 章起步，再按需扩展全本。"}
            </div>

            {!isDiagnosisMode && (preflight || selectedSourceVersion) ? (
              <div className="space-y-2 rounded-md border bg-muted/20 p-3 text-xs leading-5 text-muted-foreground">
                <div className="flex items-center justify-between gap-2">
                  <div className="font-medium text-foreground">拆书体量预检：{scale.label}</div>
                  {preflightQuery.isFetching ? <span>估算中...</span> : null}
                </div>
                <div>
                  范围约 {formatCount(effectiveSourceCharCount)} 字
                  {preflight?.detectedChapterCount ? `（识别 ${preflight.detectedChapterCount} 章）` : ""}
                </div>
                <div>
                  安全分段：{estimatedLeafCount} 个叶窗口
                  {preflight?.selectedEstimate.estimatedRollupDepth
                    ? ` + ${preflight.selectedEstimate.estimatedRollupDepth} 层树状归并`
                    : ""}
                </div>
                <div>
                  预计调用：约 {formatCount(estimatedLlmCalls)} 次
                  {preflight ? ` · 约 ${formatCount(preflight.selectedEstimate.estimatedTotalTokens)} tokens` : ""}
                </div>
                {preflight ? (
                  <div className="flex items-center justify-between gap-2 pt-1">
                    <span className="font-medium text-foreground">
                      建议预算：{formatCount(preflight.selectedEstimate.recommendedBudgetTokens)} tokens
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 px-2 text-xs"
                      onClick={() => onBudgetTokensChange(preflight.selectedEstimate.recommendedBudgetTokens)}
                    >
                      填入预算
                    </Button>
                  </div>
                ) : null}
                <div>{scale.tone}</div>
              </div>
            ) : null}

            {!isDiagnosisMode && preflight?.presets.length ? (
              <div className="space-y-2 rounded-md border bg-muted/10 p-3">
                <div className="text-xs font-medium text-foreground">快捷推荐方案（点击一键填入范围与预算）</div>
                <div className="space-y-2">
                  {preflight.presets.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => applyPreflightPreset(preset)}
                      className="w-full rounded-md border bg-background p-2.5 text-left transition-colors hover:border-primary/50 hover:bg-primary/[0.03]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-foreground">{preset.label}</span>
                        {preset.recommended ? (
                          <Badge variant="default" className="h-5 px-1.5 text-[10px]">推荐</Badge>
                        ) : null}
                      </div>
                      <div className="mt-1 text-[11px] leading-4 text-muted-foreground">{preset.description}</div>
                      <div className="mt-1.5 text-[11px] font-mono text-muted-foreground">
                        约 {formatCount(preset.estimate.estimatedTotalCalls)} 次调用 · 建议预算{" "}
                        {formatCount(preset.estimate.recommendedBudgetTokens)} tokens
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {!isDiagnosisMode && sourceDocument ? (
              <div className="rounded-md border bg-muted/20 p-3 text-xs text-muted-foreground">
                版本数：{sourceDocument.versions.length} | 已有拆书：{sourceDocument.bookAnalysisCount}
              </div>
            ) : null}
          </aside>
        </div>
      </AppDialogContent>
    </Dialog>
  );
}
