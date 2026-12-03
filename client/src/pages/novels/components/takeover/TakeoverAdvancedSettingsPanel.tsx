import type { ReactNode } from "react";
import type {
  DirectorRunMode,
  DirectorTakeoverEntryReadiness,
  DirectorTakeoverEntryStep,
  DirectorTakeoverPreview,
  DirectorTakeoverReadinessResponse,
  DirectorTakeoverStrategy,
} from "@novelfoundry/shared/types/novelDirector";
import type { StyleBinding, StyleIntentSummary, StyleProfile } from "@novelfoundry/shared/types/styleEngine";
import AutoDirectorApprovalStrategyPanel from "@/components/autoDirector/AutoDirectorApprovalStrategyPanel";
import LLMSelector from "@/components/common/LLMSelector";
import SelectControl from "@/components/common/SelectControl";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { AUTO_DIRECTOR_MOBILE_CLASSES } from "@/mobile/autoDirector";
import { DirectorAutoExecutionPlanFields } from "../directorAutoExecutionPlan.shared";
import { isTakeoverEntryStepAllowedForScope } from "../novelExistingProjectTakeoverViewModel";
import type { useDirectorAutoApprovalDraft } from "../useDirectorAutoApprovalDraft";
import type { TakeoverAutoExecutionDraftState } from "./useTakeoverDialogController";

const RUN_MODE_OPTIONS: Array<{ value: DirectorRunMode; label: string; description: string }> = [
  {
    value: "auto_to_ready",
    label: "推进到可开写",
    description: "AI 会补齐正文生产前需要的资源，再让你选择简易生产或专业生产。",
  },
];

const STRATEGY_OPTIONS: Array<{ value: DirectorTakeoverStrategy; label: string; description: string }> = [
  {
    value: "continue_existing",
    label: "继续已有进度",
    description: "优先跳过已完成资产，只补缺失部分或恢复当前批次。",
  },
  {
    value: "restart_current_step",
    label: "重新生成当前步",
    description: "先清空当前步骤产出，再按该步骤重新生成。",
  },
];

interface TakeoverAdvancedSettingsPanelProps {
  runMode: DirectorRunMode;
  onRunModeChange: (mode: DirectorRunMode) => void;
  postGenerationStyleReviewEnabled: boolean;
  onPostGenerationStyleReviewChange: (enabled: boolean) => void;
  autoExecutionDraft: TakeoverAutoExecutionDraftState;
  onAutoExecutionDraftChange: (patch: Partial<TakeoverAutoExecutionDraftState>) => void;
  autoApprovalDraft: ReturnType<typeof useDirectorAutoApprovalDraft>;
  styleProfiles: StyleProfile[];
  selectedStyleProfileId: string;
  onSelectedStyleProfileIdChange: (profileId: string) => void;
  currentNovelStyleBindings: StyleBinding[];
  selectedStyleSummary: StyleIntentSummary | null;
  readiness: DirectorTakeoverReadinessResponse | null;
  readinessLoading: boolean;
  readinessErrorMessage: string | null;
  selectedEntryStep: DirectorTakeoverEntryStep;
  onSelectedEntryStepChange: (step: DirectorTakeoverEntryStep) => void;
  selectedStrategy: DirectorTakeoverStrategy;
  onSelectedStrategyChange: (strategy: DirectorTakeoverStrategy) => void;
  selectedScopeMode: "book" | "chapter_range" | "volume";
  selectedEntry: DirectorTakeoverEntryReadiness | null;
  selectedPreview: DirectorTakeoverPreview | null;
  isStarting: boolean;
  onEnterActiveReadinessTask: () => void;
  submitBar: ReactNode;
}

export default function TakeoverAdvancedSettingsPanel({
  runMode,
  onRunModeChange,
  postGenerationStyleReviewEnabled,
  onPostGenerationStyleReviewChange,
  autoExecutionDraft,
  onAutoExecutionDraftChange,
  autoApprovalDraft,
  styleProfiles,
  selectedStyleProfileId,
  onSelectedStyleProfileIdChange,
  currentNovelStyleBindings,
  selectedStyleSummary,
  readiness,
  readinessLoading,
  readinessErrorMessage,
  selectedEntryStep,
  onSelectedEntryStepChange,
  selectedStrategy,
  onSelectedStrategyChange,
  selectedScopeMode,
  selectedEntry,
  selectedPreview,
  isStarting,
  onEnterActiveReadinessTask,
  submitBar,
}: TakeoverAdvancedSettingsPanelProps) {
  return (
    <div className="mt-4 space-y-4">
      <div className="min-w-0 rounded-xl border bg-background/80 p-3 sm:p-4">
        <div className="text-sm font-medium text-foreground">模型设置</div>
        <div className="mt-3"><LLMSelector /></div>
      </div>

      <div className="min-w-0 rounded-xl border bg-background/80 p-3 sm:p-4">
        <div className="text-sm font-medium text-foreground">自动导演运行方式</div>
        <div className="mt-3 rounded-lg border bg-muted/15 p-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="space-y-1">
              <div className="text-sm font-medium text-foreground">正文后去 AI 检测与修正</div>
              <div className={`text-xs leading-5 text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>
                开启后，章节正文生成完成时会检测 AI 味风险，并在命中可修正问题时生成修订稿。
              </div>
            </div>
            <Switch
              aria-label="正文后去 AI 检测与修正"
              checked={postGenerationStyleReviewEnabled}
              onCheckedChange={onPostGenerationStyleReviewChange}
            />
          </div>
        </div>
        <div className="mt-3 grid min-w-0 gap-3 sm:grid-cols-2">
          {RUN_MODE_OPTIONS.map((option) => {
            const active = option.value === runMode;
            return (
              <button
                key={option.value}
                type="button"
                className={`rounded-xl border px-3 py-3 text-left transition ${
                  active ? "border-primary bg-primary/10 shadow-sm" : "border-border bg-background hover:border-primary/40"
                }`}
                onClick={() => onRunModeChange(option.value)}
              >
                <div className="text-sm font-medium text-foreground">{option.label}</div>
                <div className={`mt-1 text-xs leading-5 text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>{option.description}</div>
              </button>
            );
          })}
        </div>
        {runMode === "auto_to_execution" ? (
          <>
            <DirectorAutoExecutionPlanFields
              draft={autoExecutionDraft}
              onChange={onAutoExecutionDraftChange}
              usage="takeover"
            />
            <AutoDirectorApprovalStrategyPanel
              enabled={autoApprovalDraft.enabled}
              approvalPointCodes={autoApprovalDraft.codes}
              groups={autoApprovalDraft.groups}
              approvalPoints={autoApprovalDraft.points}
              onEnabledChange={autoApprovalDraft.setEnabled}
              onApprovalPointCodesChange={autoApprovalDraft.setCodes}
            />
          </>
        ) : null}
        {runMode === "full_book_autopilot" ? (
          <div className={`mt-3 rounded-md border border-primary/15 bg-primary/5 p-3 text-xs leading-5 text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>
            <div className="text-sm font-medium text-foreground">全书自动接管</div>
            <div className="mt-1">
              系统会以整本书为目标接管当前项目，继续补齐规划、章节执行、审校和修复。只有模型不可用、服务异常、正文保护或不可恢复风险会停下。
            </div>
          </div>
        ) : null}
      </div>

      <div className="min-w-0 rounded-xl border bg-background/80 p-3 sm:p-4">
        <div className="text-sm font-medium text-foreground">本次接管使用的写法</div>
        <div className={`mt-1 text-xs leading-5 text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>
          绑定书级默认写法后，接管时建议沿用它。前半段导演只读取轻量摘要，避免干扰结构规划。
        </div>
        <div className="mt-3 space-y-3">
          <SelectControl
            className="w-full rounded-md border bg-background p-2 text-sm"
            value={selectedStyleProfileId}
            onChange={(event) => onSelectedStyleProfileIdChange(event.target.value)}
          >
            <option value="">先只沿用文风关键词</option>
            {styleProfiles.map((profile) => (
              <option key={profile.id} value={profile.id}>{profile.name}</option>
            ))}
          </SelectControl>
          {currentNovelStyleBindings.length > 0 ? (
            <div className={`rounded-lg border bg-muted/15 p-3 text-xs leading-6 text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>
              当前书级默认写法：{currentNovelStyleBindings
                .map((binding) => binding.styleProfile?.name ?? binding.styleProfileId)
                .join(" / ")}
            </div>
          ) : null}
          {selectedStyleSummary?.stageSummaryLines.length ? (
            <div className={`rounded-lg border bg-muted/15 p-3 text-xs leading-6 text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>
              本阶段仅生效的写法摘要：{selectedStyleSummary.stageSummaryLines.join("；")}
            </div>
          ) : null}
        </div>
      </div>

      <div className="min-w-0 rounded-xl border bg-background/80 p-3 sm:p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="text-sm font-medium text-foreground">接续位置</div>
          {readinessLoading ? <Badge variant="outline">读取中</Badge> : null}
        </div>
        {readinessErrorMessage ? (
          <div className={`mt-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>
            {readinessErrorMessage}
          </div>
        ) : null}

        {readiness ? (
          <>
            <div className="mt-3 grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg border bg-muted/15 p-3">
                <div className="text-xs text-muted-foreground">书级规划</div>
                <div className="mt-1 text-sm font-medium text-foreground">{readiness.snapshot.hasStoryMacroPlan ? "已具备" : "未具备"}</div>
              </div>
              <div className="rounded-lg border bg-muted/15 p-3">
                <div className="text-xs text-muted-foreground">创作约束</div>
                <div className="mt-1 text-sm font-medium text-foreground">{readiness.snapshot.hasBookContract ? "已具备" : "未具备"}</div>
              </div>
              <div className="rounded-lg border bg-muted/15 p-3">
                <div className="text-xs text-muted-foreground">角色数量</div>
                <div className="mt-1 text-sm font-medium text-foreground">{readiness.snapshot.characterCount}</div>
              </div>
              <div className="rounded-lg border bg-muted/15 p-3">
                <div className="text-xs text-muted-foreground">卷 / 当前卷章节</div>
                <div className="mt-1 text-sm font-medium text-foreground">{readiness.snapshot.volumeCount} / {readiness.snapshot.firstVolumeChapterCount}</div>
              </div>
            </div>

            {readiness.hasActiveTask ? (
              <div className="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/10 p-4">
                <div className="text-sm font-medium text-foreground">当前已有自动导演任务</div>
                <div className="mt-1 text-sm text-muted-foreground">为避免重复接管，请先处理当前自动导演任务。</div>
                <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:justify-end">
                  <Button
                    type="button"
                    variant="outline"
                    className="w-full sm:w-auto"
                    onClick={onEnterActiveReadinessTask}
                  >
                    处理当前任务
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <div className="mt-4 grid min-w-0 gap-3 md:grid-cols-2 xl:grid-cols-3">
                  {readiness.entrySteps.map((entry) => {
                    const active = entry.step === selectedEntryStep;
                    const allowedForScope = isTakeoverEntryStepAllowedForScope(entry.step, selectedScopeMode);
                    const disabled = !entry.available || !allowedForScope || isStarting;
                    return (
                      <button
                        key={entry.step}
                        type="button"
                        disabled={disabled}
                        className={`min-w-0 rounded-xl border px-4 py-4 text-left transition ${
                          active ? "border-primary bg-primary/10 shadow-sm" : !disabled ? "border-border bg-background hover:border-primary/40" : "border-border/60 bg-muted/20 opacity-70"
                        }`}
                        onClick={() => onSelectedEntryStepChange(entry.step)}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="break-words text-sm font-medium text-foreground [overflow-wrap:anywhere]">{entry.label}</div>
                          <div className="flex shrink-0 flex-wrap items-center gap-2">
                            {entry.recommended ? <Badge>推荐</Badge> : null}
                            <Badge variant="outline">{entry.status}</Badge>
                          </div>
                        </div>
                        <div className={`mt-2 text-xs leading-5 text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>{entry.description}</div>
                        <div className={`mt-3 text-xs leading-5 text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>
                          {allowedForScope ? entry.reason : "当前范围不能从这一步开始。章节范围从节奏拆章开始，卷范围从卷战略开始。"}
                        </div>
                      </button>
                    );
                  })}
                </div>

                <div className="mt-4 grid min-w-0 gap-3 md:grid-cols-2">
                  {STRATEGY_OPTIONS.map((option) => {
                    const active = option.value === selectedStrategy;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        className={`min-w-0 rounded-xl border px-4 py-4 text-left transition ${
                          active ? "border-primary bg-primary/10 shadow-sm" : "border-border bg-background hover:border-primary/40"
                        }`}
                        onClick={() => onSelectedStrategyChange(option.value)}
                      >
                        <div className="break-words text-sm font-medium text-foreground [overflow-wrap:anywhere]">{option.label}</div>
                        <div className={`mt-2 text-xs leading-5 text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>{option.description}</div>
                      </button>
                    );
                  })}
                </div>

                {selectedEntry ? (
                  <div className="mt-4 min-w-0 rounded-xl border bg-muted/15 p-3 sm:p-4">
                    <div className="text-sm font-medium text-foreground">本次接管预览</div>
                    <div className={`mt-2 text-sm text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>{selectedPreview?.summary ?? selectedEntry.reason}</div>
                    <div className={`mt-3 text-xs leading-5 text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>{selectedPreview?.effectSummary ?? selectedEntry.description}</div>
                    {selectedPreview ? (
                      <>
                        <div className="mt-3 flex min-w-0 flex-wrap gap-2">
                          <Badge variant="secondary" className="max-w-full whitespace-normal break-words text-left [overflow-wrap:anywhere]">当前页：{selectedEntry.label}</Badge>
                          <Badge variant="outline" className="max-w-full whitespace-normal break-words text-left [overflow-wrap:anywhere]">实际接管：{selectedPreview.effectiveStep}</Badge>
                          <Badge variant="outline" className="max-w-full whitespace-normal break-words text-left [overflow-wrap:anywhere]">执行阶段：{selectedPreview.effectiveStage}</Badge>
                          {selectedPreview.usesCurrentBatch ? <Badge>恢复当前批次</Badge> : null}
                        </div>
                        {readiness.activePipelineJob ? (
                          <div className={`mt-3 text-xs leading-5 text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>
                            当前活动批次：{readiness.activePipelineJob.currentItemLabel || `范围 ${readiness.activePipelineJob.startOrder}-${readiness.activePipelineJob.endOrder}`}
                          </div>
                        ) : null}
                        {readiness.latestCheckpoint?.checkpointType ? (
                          <div className={`mt-2 text-xs leading-5 text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>
                            最近检查点：{readiness.latestCheckpoint.checkpointType}
                            {readiness.latestCheckpoint.chapterOrder ? ` · 第${readiness.latestCheckpoint.chapterOrder}章` : ""}
                          </div>
                        ) : null}
                        {readiness.executableRange ? (
                          <div className={`mt-2 text-xs leading-5 text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>
                            当前可执行范围：第 {readiness.executableRange.startOrder}-{readiness.executableRange.endOrder} 章
                            {readiness.executableRange.nextChapterOrder ? ` · 下一章第 ${readiness.executableRange.nextChapterOrder} 章` : ""}
                          </div>
                        ) : null}
                        {selectedPreview.skipSteps.length > 0 ? (
                          <div className={`mt-3 text-xs leading-5 text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>会跳过：{selectedPreview.skipSteps.join(" / ")}</div>
                        ) : null}
                        <div className={`mt-3 space-y-1 text-xs leading-5 text-muted-foreground ${AUTO_DIRECTOR_MOBILE_CLASSES.wrapText}`}>
                          {selectedPreview.impactNotes.map((note) => <div key={note}>• {note}</div>)}
                        </div>
                      </>
                    ) : null}
                  </div>
                ) : null}

                {submitBar}
              </>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}
