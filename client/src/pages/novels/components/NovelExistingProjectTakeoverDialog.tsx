import type { DirectorTakeoverEntryStep } from "@novelfoundry/shared/types/novelDirector";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AUTO_DIRECTOR_MOBILE_CLASSES } from "@/mobile/autoDirector";
import type { NovelBasicFormState } from "../novelBasicInfo.shared";
import TakeoverAdvancedSettingsPanel from "./takeover/TakeoverAdvancedSettingsPanel";
import TakeoverContextSummaryPanel from "./takeover/TakeoverContextSummaryPanel";
import TakeoverDiagnosisPanel from "./takeover/TakeoverDiagnosisPanel";
import { useTakeoverDialogController } from "./takeover/useTakeoverDialogController";

interface NovelExistingProjectTakeoverDialogProps {
  novelId: string;
  basicForm: NovelBasicFormState;
  genreOptions: Array<{ id: string; path: string; label: string }>;
  storyModeOptions: Array<{ id: string; path: string; name: string }>;
  worldOptions: Array<{ id: string; name: string }>;
  triggerVariant?: "default" | "outline" | "secondary";
  defaultEntryStep?: DirectorTakeoverEntryStep;
  workflowTaskId?: string | null;
}

export default function NovelExistingProjectTakeoverDialog({
  novelId,
  basicForm,
  genreOptions,
  storyModeOptions,
  worldOptions,
  triggerVariant = "outline",
  defaultEntryStep = "basic",
  workflowTaskId,
}: NovelExistingProjectTakeoverDialogProps) {
  const controller = useTakeoverDialogController({
    novelId,
    basicForm,
    genreOptions,
    storyModeOptions,
    worldOptions,
    defaultEntryStep,
    workflowTaskId,
  });

  return (
    <>
      <Button type="button" variant={triggerVariant} size="sm" onClick={() => controller.setOpen(true)}>
        AI 自动导演接管
      </Button>
      <Dialog open={controller.open} onOpenChange={controller.setOpen}>
        <DialogContent className={AUTO_DIRECTOR_MOBILE_CLASSES.takeoverDialogContent}>
          <DialogHeader className="shrink-0 border-b px-4 pb-4 pr-12 pt-5 text-left sm:px-6 sm:pt-6">
            <DialogTitle>让 AI 从当前项目继续自动导演</DialogTitle>
            <DialogDescription>
              先读取当前项目真实进度，再明确告诉你这次会跳过、继续还是重跑哪些步骤。
            </DialogDescription>
          </DialogHeader>
          <div className={AUTO_DIRECTOR_MOBILE_CLASSES.dialogBody}>
            <div className="min-w-0 space-y-4">
              <TakeoverContextSummaryPanel lines={controller.contextLines} />
              <TakeoverDiagnosisPanel
                guidance={controller.takeoverGuidance}
                inspection={controller.progressInspection}
                isLoadingReadiness={controller.readinessLoading}
                readinessErrorMessage={controller.readinessErrorMessage}
                isLoadingTaskSnapshot={controller.taskSnapshotLoading}
                hasTaskSnapshotError={controller.hasTaskSnapshotError}
                hasCurrentTask={controller.hasCurrentTask}
                chapterTarget={controller.quickChapterTarget}
                isAdvancedOpen={controller.advancedOpen}
                isStarting={controller.isStarting}
                startDisabled={controller.startDisabled}
                onEnterCurrentTask={controller.enterCurrentTask}
                onChapterTargetChange={controller.setSelectedChapterTargetOrder}
                onStart={controller.startTakeover}
              />
              <details
                className="min-w-0 rounded-xl border bg-background/80 p-3 sm:p-4"
                open={controller.advancedOpen}
                onToggle={(event) => controller.setAdvancedOpen(event.currentTarget.open)}
              >
                <summary className="cursor-pointer text-sm font-medium text-foreground">
                  高级设置
                </summary>
                <TakeoverAdvancedSettingsPanel
                  runMode={controller.runMode}
                  onRunModeChange={controller.setRunMode}
                  postGenerationStyleReviewEnabled={controller.postGenerationStyleReviewEnabled}
                  onPostGenerationStyleReviewChange={controller.setPostGenerationStyleReviewEnabled}
                  autoExecutionDraft={controller.autoExecutionDraft}
                  onAutoExecutionDraftChange={controller.updateAutoExecutionDraft}
                  autoApprovalDraft={controller.autoApprovalDraft}
                  styleProfiles={controller.styleProfiles}
                  selectedStyleProfileId={controller.selectedStyleProfileId}
                  onSelectedStyleProfileIdChange={controller.setSelectedStyleProfileId}
                  currentNovelStyleBindings={controller.currentNovelStyleBindings}
                  selectedStyleSummary={controller.selectedStyleSummary}
                  readiness={controller.readiness}
                  readinessLoading={controller.readinessLoading}
                  readinessErrorMessage={controller.readinessErrorMessage}
                  selectedEntryStep={controller.selectedEntryStep}
                  onSelectedEntryStepChange={controller.setSelectedEntryStep}
                  selectedStrategy={controller.selectedStrategy}
                  onSelectedStrategyChange={controller.setSelectedStrategy}
                  selectedScopeMode={controller.selectedScopeMode}
                  selectedEntry={controller.selectedEntry}
                  selectedPreview={controller.selectedPreview}
                  isStarting={controller.isStarting}
                  onEnterActiveReadinessTask={controller.enterActiveReadinessTask}
                  submitBar={(
                    <div className={AUTO_DIRECTOR_MOBILE_CLASSES.takeoverSubmitBar}>
                      <Button
                        type="button"
                        className={AUTO_DIRECTOR_MOBILE_CLASSES.fullWidthAction}
                        disabled={controller.advancedStartDisabled}
                        onClick={controller.startTakeover}
                      >
                        {controller.isStarting ? "启动中..." : "按高级设置启动"}
                      </Button>
                    </div>
                  )}
                />
              </details>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
