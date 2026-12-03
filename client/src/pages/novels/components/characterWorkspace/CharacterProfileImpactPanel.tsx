import { useEffect, useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ExternalLink, FileSearch, RotateCcw } from "lucide-react";
import type { Character, CharacterProfileImpactPreview } from "@novelfoundry/shared/types/novel";
import { previewCharacterProfileImpact } from "@/api/novel";
import AiButton from "@/components/common/AiButton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { CharacterFormState } from "../characterPanel/characterPanel.types";
import {
  buildCharacterProfileImpactPatch,
  describeCharacterProfileChangedFields,
  mergeCharacterProfileImpactPreview,
} from "./characterProfileImpact.helpers";

interface CharacterProfileImpactPanelProps {
  novelId: string;
  selectedCharacter: Character;
  characterForm: CharacterFormState;
}

export default function CharacterProfileImpactPanel(props: CharacterProfileImpactPanelProps) {
  const { novelId, selectedCharacter, characterForm } = props;
  const [preview, setPreview] = useState<CharacterProfileImpactPreview | null>(null);
  const [scannedSignature, setScannedSignature] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const patch = useMemo(
    () => buildCharacterProfileImpactPatch(selectedCharacter, characterForm),
    [selectedCharacter, characterForm],
  );
  const changedLabels = useMemo(
    () => describeCharacterProfileChangedFields(patch),
    [patch],
  );
  const currentSignature = useMemo(
    () => JSON.stringify([selectedCharacter.id, selectedCharacter.updatedAt, patch]),
    [selectedCharacter.id, selectedCharacter.updatedAt, patch],
  );

  useEffect(() => {
    setPreview(null);
    setScannedSignature(null);
    setErrorMessage(null);
  }, [selectedCharacter.id, selectedCharacter.updatedAt]);

  const previewMutation = useMutation({
    mutationFn: async (cursor?: string) => {
      const response = await previewCharacterProfileImpact(novelId, selectedCharacter.id, {
        expectedCharacterUpdatedAt: selectedCharacter.updatedAt,
        patch,
        ...(cursor ? { cursor } : {}),
      });
      if (!response.data) {
        throw new Error(response.error || "角色资料影响预览未返回结果。");
      }
      return { data: response.data, isAppend: Boolean(cursor) };
    },
    onMutate: () => {
      setErrorMessage(null);
    },
    onSuccess: ({ data, isAppend }) => {
      setPreview((current) => (isAppend ? mergeCharacterProfileImpactPreview(current, data) : data));
      setScannedSignature(currentSignature);
    },
    onError: (error) => {
      setErrorMessage(error instanceof Error ? error.message : "角色资料影响预览失败，请稍后重试。");
    },
  });

  const hasChanges = changedLabels.length > 0;
  const isStale = Boolean(preview && scannedSignature && scannedSignature !== currentSignature);

  return (
    <section className="rounded-xl border border-border/70 bg-background p-4 space-y-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex items-center gap-2 text-sm font-medium">
            <FileSearch className="h-4 w-4 text-muted-foreground" />
            <span>正文影响预览（保存前只读检查）</span>
          </div>
          <div className="mt-1 text-xs leading-5 text-muted-foreground">
            在保存角色资料修改前，分页扫描已有章节并标出可能受影响的原文片段；不会自动修改正文或角色档案。
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <AiButton
            size="sm"
            variant="outline"
            onClick={() => previewMutation.mutate(undefined)}
            disabled={!hasChanges || previewMutation.isPending}
          >
            {previewMutation.isPending ? "扫描中..." : preview ? "重新预览影响" : "预览正文影响"}
          </AiButton>
          {preview ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setPreview(null);
                setScannedSignature(null);
                setErrorMessage(null);
              }}
              disabled={previewMutation.isPending}
            >
              <RotateCcw className="h-3.5 w-3.5" />清空结果
            </Button>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        {hasChanges ? (
          <>
            <span>当前未保存改动：</span>
            {changedLabels.map((label) => (
              <Badge key={label} variant="outline" className="text-[11px]">
                {label}
              </Badge>
            ))}
          </>
        ) : (
          <span>修改上方角色名称、性别、外貌或档案字段后，即可发起保存前影响预览。</span>
        )}
      </div>

      {isStale ? (
        <div className="rounded-lg border border-amber-200 bg-amber-50/90 px-3 py-2 text-xs text-amber-900">
          你已继续修改角色表单，下方结果为上次预览内容；请点击“重新预览影响”刷新定位。
        </div>
      ) : null}

      {errorMessage ? (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900">
          {errorMessage}
        </div>
      ) : null}

      {preview ? (
        <div className="space-y-3 rounded-xl border border-border/60 bg-muted/10 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              已扫描 <strong className="text-foreground">{preview.scannedChapters}</strong> 章，发现{" "}
              <strong className="text-foreground">{preview.findings.length}</strong> 处可能受影响的原文片段
              {preview.nextCursor ? "（还有后续章节未扫描）" : "（已完成扫描）"}
            </span>
            {preview.nextCursor ? (
              <AiButton
                size="sm"
                variant="secondary"
                onClick={() => previewMutation.mutate(preview.nextCursor ?? undefined)}
                disabled={isStale || previewMutation.isPending}
              >
                {previewMutation.isPending ? "继续扫描中..." : "继续扫描后续章节"}
              </AiButton>
            ) : null}
          </div>

          {preview.findings.length === 0 ? (
            <div className="rounded-lg border border-dashed bg-background/80 px-3 py-4 text-center text-xs text-muted-foreground">
              当前已扫描章节中未发现与本次角色修改存在直接冲突的原文片段。
            </div>
          ) : (
            <div className="space-y-2.5">
              {preview.findings.map((finding, index) => (
                <div
                  key={`${finding.chapterId}:${finding.from}:${finding.to}:${index}`}
                  className="rounded-lg border border-border/70 bg-background p-3 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs font-medium text-foreground">
                      第 {finding.chapterOrder} 章 · {finding.chapterTitle || "未命名章节"}
                    </div>
                    <Button asChild size="sm" variant="ghost" className="h-7 px-2 text-xs">
                      <Link to={`/novels/${novelId}/chapters/${finding.chapterId}`}>
                        <ExternalLink className="h-3.5 w-3.5" />前往该章
                      </Link>
                    </Button>
                  </div>
                  <blockquote className="rounded-md border-l-2 border-primary/50 bg-muted/25 px-3 py-2 text-xs leading-6 text-foreground">
                    “{finding.quote}”
                  </blockquote>
                  <div className="text-xs leading-5 text-muted-foreground">
                    影响说明：{finding.reason}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}
