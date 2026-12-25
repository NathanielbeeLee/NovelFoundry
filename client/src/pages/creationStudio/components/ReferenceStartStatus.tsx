import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, RefreshCw } from "lucide-react";
import type {
  CreationStudioTaskProjection,
  ReferenceCraftBlueprint,
} from "@novelfoundry/shared/types/creationStudio";
import { retryReferenceCreation } from "@/api/creationStudio";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { useI18n } from "@/i18n";

function buildCraftBlueprintMetrics(blueprint: ReferenceCraftBlueprint): Array<{ label: string; value: string }> {
  const items: Array<{ label: string; value: string }> = [];
  if (blueprint.coverage.coversOpeningChapters) {
    if (blueprint.opening.hookPattern !== "unknown") {
      items.push({ label: "开篇钩子", value: blueprint.opening.hookPattern });
    }
    if (blueprint.opening.firstRewardByChapter !== "unknown") {
      items.push({ label: "首次爽点回报", value: `不晚于第 ${blueprint.opening.firstRewardByChapter} 章` });
    }
    if (blueprint.rhythm.chapter10RewardCount !== "unknown") {
      items.push({ label: "前 10 章小高潮", value: `约 ${blueprint.rhythm.chapter10RewardCount} 次` });
    }
    if (blueprint.rhythm.chapter30MajorReversalCount !== "unknown") {
      items.push({ label: "前 30 章大转折", value: `约 ${blueprint.rhythm.chapter30MajorReversalCount} 次` });
    }
  }
  if (blueprint.rhythm.escalationCadence !== "unknown") {
    items.push({ label: "升级节奏", value: blueprint.rhythm.escalationCadence });
  }
  if (blueprint.rhythm.endingHookPattern !== "unknown") {
    items.push({ label: "章尾钩子", value: blueprint.rhythm.endingHookPattern });
  }
  return items;
}

export default function ReferenceStartStatus({ task }: { task: CreationStudioTaskProjection }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: () => retryReferenceCreation(task.taskId),
    onSuccess: (response) => queryClient.setQueryData(["creation-studio", task.taskId], response),
    onError: (error) => toast.error(error instanceof Error ? error.message : t("creation.referenceRetryError")),
  });
  const reference = task.referenceStart;
  if (!reference) return null;
  const working = (task.status === "queued" || task.status === "running") && !reference.canRetry;
  const craftBlueprint = reference.craftBlueprint ?? task.interpretation?.referenceCraftBlueprint ?? null;
  const blueprintMetrics = craftBlueprint ? buildCraftBlueprintMetrics(craftBlueprint) : [];

  return (
    <section className="rounded-xl border bg-muted/20 p-5" aria-live="polite">
      <div className="text-sm font-medium">{t("creation.referenceStatus").replace("{title}", reference.sourceTitle)}</div>
      <p className="mt-2 text-sm leading-6 text-muted-foreground">{t("creation.referenceStatusHint")}</p>
      {reference.status === "ready" ? (
        <>
          <ul className="mt-3 space-y-1 text-sm text-muted-foreground">
            {reference.mechanisms.map((item, index) => <li key={index}>· {item}</li>)}
          </ul>
          {craftBlueprint ? (
            <div className="mt-4 rounded-lg border border-border/70 bg-background/80 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-medium text-foreground">参考节奏与工艺蓝图（已隔离原作设定）</div>
                <Badge variant="outline" className="text-[11px] font-normal">
                  分析范围：{craftBlueprint.coverage.analyzedChapterRange}
                </Badge>
              </div>
              {!craftBlueprint.coverage.coversOpeningChapters ? (
                <p className="mt-1.5 text-xs text-muted-foreground">
                  本次拆书范围未覆盖第 1–30 章，开篇与前 30 章指标保持留白，仅借鉴可验证的推进与章尾节奏。
                </p>
              ) : null}
              {blueprintMetrics.length > 0 ? (
                <div className="mt-2.5 grid gap-2 sm:grid-cols-2">
                  {blueprintMetrics.map((metric) => (
                    <div key={metric.label} className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-xs">
                      <div className="text-muted-foreground">{metric.label}</div>
                      <div className="mt-0.5 font-medium text-foreground">{metric.value}</div>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          <p className="mt-4 whitespace-pre-wrap text-sm leading-7">{task.idea}</p>
          {!task.novelId && !task.productionTaskId ? (
            <Button className="mt-3" variant="outline" size="sm" disabled={mutation.isPending} onClick={() => mutation.mutate()}>
              <RefreshCw className="mr-2 h-4 w-4" />
              {t("creation.referenceRetry")}
            </Button>
          ) : null}
        </>
      ) : (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <p className="flex items-center gap-2 text-sm">
            {working ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {task.error || (reference.canRetry ? t("creation.referenceInterrupted") : task.currentAction || t("creation.referencePreparing"))}
          </p>
          {reference.canRetry ? (
            <Button variant="outline" size="sm" disabled={mutation.isPending} onClick={() => mutation.mutate()}>
              <RefreshCw className="mr-2 h-4 w-4" />
              {t("creation.referenceRetry")}
            </Button>
          ) : null}
        </div>
      )}
    </section>
  );
}
