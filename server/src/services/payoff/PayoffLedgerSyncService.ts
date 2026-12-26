import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import type { AuditReport, PayoffLedgerResponse } from "@novelfoundry/shared/types/novel";
import type { PayoffLedgerItem } from "@novelfoundry/shared/types/payoffLedger";
import {
  artifactPrisma as prisma,
  buildContentHash,
  runWithChapterSource,
  StaleChapterSourceError,
  type ChapterProjectionSideEffectFence,
} from "../novel/artifacts/persistence";
import { SideEffectLeaseLostError } from "../../events/sideEffects/NovelSideEffectJobTypes";
import { runStructuredPrompt } from "../../prompting/core/promptRunner";
import { payoffLedgerSyncPrompt } from "../../prompting/prompts/payoff/payoffLedgerSync.prompts";
import {
  appendStaleRiskSignal,
  buildPayoffLedgerResponse,
  buildSyntheticPayoffIssues,
  clearStaleRiskSignal,
  dedupeRiskSignals,
  mapPayoffLedgerRow,
  resolvePayoffLedgerSyncLedgerKey,
  sanitizePayoffLedgerSyncItem,
  serializeLedgerJson,
} from "./payoffLedgerShared";
import {
  createNovelChapterReferenceLookup,
  normalizePayoffLedgerPromptChapterRefs,
} from "./payoffLedgerChapterRefs";
import { lockProjectionSourceRow } from "../../modules/novel/quality/sourceRowLock";
import { resolveSupersededBookContractLedgerKeys } from "./domain/payoffLedgerSourceLifecycle";
import {
  buildPayoffLedgerVersionFingerprint,
  buildPayoffUpstreamSnapshot,
  compactPayoffText as compactText,
  formatMajorPayoffs,
  normalizePayoffConflict as normalizeConflict,
  PayoffLedgerConcurrentUpdateError,
  safeParsePayoffJson as safeParseJson,
} from "./domain/payoffLedgerConsistency";
import { collectPayoffReferencedChapterIds, projectPayoffRowsForChapterOrder } from "./domain/payoffTemporalScope";
import {
  isUserRetiredPayoff,
  mergePayoffEvidenceWithHostMetadata,
} from "./domain/payoffHostMetadata";
import {
  buildBoundedReconcileWindow,
  loadFoldedForeshadowsForStage2,
  syncWindowedLedgerOpenConflicts,
} from "./domain/payoffReconcileWindow";
import { buildBookContractPayoffSources } from "./sources/bookContractPayoffSources";

interface PayoffLedgerSyncOptions {
  signal?: AbortSignal;
  provider?: LLMProvider;
  model?: string;
  temperature?: number;
  chapterOrder?: number | null;
  sourceChapterId?: string | null;
  expectedContentHash?: string;
  stage1StateSnapshotId?: string | null;
  sideEffectFence?: ChapterProjectionSideEffectFence;
  onBeforeCommit?: () => Promise<void>;
}

interface PayoffLedgerReadOptions extends PayoffLedgerSyncOptions {
  syncIfMissing?: boolean;
  includeCurrentChapter?: boolean;
}

export class PayoffLedgerSyncService {
  private async getResolvedChapterOrder(novelId: string, options: PayoffLedgerSyncOptions): Promise<number | null> {
    if (typeof options.chapterOrder === "number") {
      return options.chapterOrder;
    }
    const [sourceChapter, latestChapter] = await Promise.all([
      options.sourceChapterId
        ? prisma.chapter.findFirst({
          where: { id: options.sourceChapterId, novelId },
          select: { order: true },
        })
        : Promise.resolve(null),
      prisma.chapter.findFirst({
        where: { novelId },
        orderBy: { order: "desc" },
        select: { order: true },
      }),
    ]);
    return sourceChapter?.order ?? latestChapter?.order ?? null;
  }

  private async loadLedgerRows(novelId: string) {
    return prisma.payoffLedgerItem.findMany({
      where: { novelId },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
    });
  }

  private async buildSyncPromptInput(
    novelId: string,
    options: PayoffLedgerSyncOptions,
    existingRows: Awaited<ReturnType<PayoffLedgerSyncService["loadLedgerRows"]>>,
  ) {
    const chapterOrder = await this.getResolvedChapterOrder(novelId, options);
    const [novel, volumeRows, foldedStage2, openConflicts, recentAuditReports] = await Promise.all([
      prisma.novel.findUnique({
        where: { id: novelId },
        select: {
          id: true,
          title: true,
          storyMacroPlan: {
            select: {
              decompositionJson: true,
            },
          },
          bookContract: {
            select: {
              chapter3Payoff: true,
              chapter10Payoff: true,
              chapter30Payoff: true,
            },
          },
        },
      }),
      prisma.volumePlan.findMany({
        where: { novelId },
        orderBy: { sortOrder: "asc" },
        include: {
          chapters: {
            orderBy: { chapterOrder: "asc" },
            select: {
              id: true,
              chapterOrder: true,
              title: true,
              summary: true,
              payoffRefsJson: true,
            },
          },
        },
      }),
      loadFoldedForeshadowsForStage2({
        novelId,
        chapterOrder,
        sourceChapterId: options.sourceChapterId,
        expectedContentHash: options.expectedContentHash,
        stage1StateSnapshotId: options.stage1StateSnapshotId,
        db: prisma as unknown as Parameters<typeof loadFoldedForeshadowsForStage2>[0]["db"],
      }),
      prisma.openConflict.findMany({
        where: {
          novelId,
          status: "open",
          ...(typeof chapterOrder === "number"
            ? {
                OR: [
                  { chapter: { is: null } },
                  { chapter: { is: { order: { lte: chapterOrder } } } },
                ],
              }
            : {}),
        },
        orderBy: [{ updatedAt: "desc" }],
        take: 8,
      }),
      prisma.auditReport.findMany({
        where: {
          novelId,
          auditType: "plot",
          ...(typeof chapterOrder === "number"
            ? { chapter: { is: { order: { lte: chapterOrder } } } }
            : {}),
        },
        orderBy: [{ createdAt: "desc" }],
        take: 4,
        include: {
          issues: {
            where: { status: "open" },
            orderBy: { createdAt: "desc" },
          },
        },
      }),
    ]);

    if (!novel) {
      throw new Error("小说不存在。");
    }

    const activeVolume = typeof chapterOrder === "number"
      ? volumeRows.find((volume) => volume.chapters.some((chapter) => chapter.chapterOrder === chapterOrder))
      : volumeRows.at(-1) ?? null;

    const activeVolumeSummary = activeVolume
      ? [
        `当前卷：第${activeVolume.sortOrder}卷《${activeVolume.title}》`,
        `卷摘要：${compactText(activeVolume.summary)}`,
        `卷 open payoffs：${safeParseJson<string[]>(activeVolume.openPayoffsJson, []).join("；") || "无"}`,
        activeVolume.chapters.length > 0
          ? `卷章节范围：${activeVolume.chapters[0]?.chapterOrder ?? "-"}-${activeVolume.chapters[activeVolume.chapters.length - 1]?.chapterOrder ?? "-"}`
          : "卷章节范围：无",
      ].join("\n")
      : `当前暂无激活卷窗口。${volumeRows.length > 0 ? `已有卷：${volumeRows.map((item) => `第${item.sortOrder}卷《${item.title}》`).join("；")}` : ""}`;

    const latestChapterContext = [
      typeof chapterOrder === "number" ? `当前章节序号：第${chapterOrder}章` : "当前章节序号：未知",
      `折叠状态快照来源：${foldedStage2.sourceChapterLabel}`,
      foldedStage2.snapshotSummary ? `状态快照摘要：${foldedStage2.snapshotSummary}` : "",
    ].filter(Boolean).join("\n");

    const openPayoffsText = volumeRows.length > 0
      ? volumeRows.map((volume) => {
        const openPayoffs = safeParseJson<string[]>(volume.openPayoffsJson, []);
        if (openPayoffs.length === 0) {
          return "";
        }
        return `【第${volume.sortOrder}卷 ${volume.title}】 ${openPayoffs.map((item) => compactText(item, "无")).join("；")}`;
      }).filter(Boolean).join("\n\n") || "无"
      : "无";

    const boundedWindow = buildBoundedReconcileWindow({
      volumeRows,
      existingRows,
      chapterOrder,
      parsePayoffRefs: (json) => safeParseJson<string[]>(json, []),
      compactText,
    });
    const chapterPayoffRefsText = boundedWindow.chapterPayoffRefsText;

    const foreshadowStatesText = foldedStage2.foreshadowStates.length
      ? foldedStage2.foreshadowStates.map((item) => (
        [
          `标题：${item.title}`,
          `状态：${compactText(item.status)}`,
          item.summary ? `摘要：${item.summary}` : "",
          item.setupChapterId ? `setupChapterId：${item.setupChapterId}` : "",
          item.payoffChapterId ? `payoffChapterId：${item.payoffChapterId}` : "",
        ].filter(Boolean).join(" | ")
      )).join("\n")
      : "无";

    const payoffConflictsText = openConflicts.length > 0
      ? openConflicts.map((row) => {
        const conflict = normalizeConflict(row);
        return [
          `${conflict.conflictType}/${conflict.severity}：${conflict.title}`,
          compactText(conflict.summary),
          conflict.resolutionHint ? `修复建议：${compactText(conflict.resolutionHint)}` : "",
        ].filter(Boolean).join(" | ");
      }).join("\n")
      : "无";

    const payoffAuditIssuesText = recentAuditReports.length > 0
      ? recentAuditReports.flatMap((report) => report.issues.map((issue) => (
        `${issue.code} (${issue.severity})：${compactText(issue.description)} | 证据：${compactText(issue.evidence)}`
      ))).join("\n") || "无"
      : "无";

    return {
      chapterOrder,
      latestSnapshotId: foldedStage2.latestSnapshotId,
      windowedLedgerKeys: boundedWindow.windowedLedgerKeys,
      retiredLedgerKeys: boundedWindow.retiredLedgerKeys,
      foldedTouchedTitles: new Set(
        foldedStage2.foreshadowStates.map((item) => item.title.trim().toLowerCase()).filter(Boolean),
      ),
      promptInput: {
        novelTitle: novel.title,
        bookContractPayoffs: buildBookContractPayoffSources(novel.bookContract),
        activeVolumeSummary,
        latestChapterContext,
        existingLedgerIndexText: boundedWindow.existingLedgerIndexText,
        majorPayoffsText: formatMajorPayoffs(novel.storyMacroPlan?.decompositionJson),
        openPayoffsText,
        chapterPayoffRefsText,
        foreshadowStatesText,
        payoffConflictsText,
        payoffAuditIssuesText,
      },
    };
  }

  private async syncLedgerOpenConflicts(
    novelId: string,
    items: PayoffLedgerItem[],
    scopedLedgerKeys: Set<string>,
    dbClient: { openConflict: typeof prisma.openConflict } = prisma,
  ): Promise<void> {
    await syncWindowedLedgerOpenConflicts({
      novelId,
      items,
      scopedLedgerKeys,
      dbClient,
    });
  }

  async getPayoffLedger(novelId: string, options: PayoffLedgerReadOptions = {}): Promise<PayoffLedgerResponse> {
    let rows = await this.loadLedgerRows(novelId);
    if (rows.length === 0 && options.syncIfMissing !== false) {
      try {
        await this.syncLedger(novelId, options);
      } catch {
        // Fall through to read whatever rows are currently persisted.
      }
      rows = await this.loadLedgerRows(novelId);
    }
    let projectedRows = rows;
    if (typeof options.chapterOrder === "number" && Number.isFinite(options.chapterOrder)) {
      const maxOrder = options.includeCurrentChapter ? options.chapterOrder : options.chapterOrder - 1;
      const refChapterIds = collectPayoffReferencedChapterIds(rows);
      const chapterOrderMap = refChapterIds.length > 0
        ? new Map(
            (await prisma.chapter.findMany({
              where: { novelId, id: { in: refChapterIds } },
              select: { id: true, order: true },
            })).map((ch) => [ch.id, ch.order]),
          )
        : new Map<string, number>();
      projectedRows = projectPayoffRowsForChapterOrder(rows, maxOrder, chapterOrderMap);
    }
    return buildPayoffLedgerResponse(projectedRows.map(mapPayoffLedgerRow), options.chapterOrder);
  }

  async syncLedger(novelId: string, options: PayoffLedgerSyncOptions = {}): Promise<PayoffLedgerResponse> {
    options.signal?.throwIfAborted();
    const existingRows = await this.loadLedgerRows(novelId);
    const expectedLedgerVersion = buildPayoffLedgerVersionFingerprint(existingRows);
    const hasSourceGuard = Boolean(options.expectedContentHash && options.sourceChapterId);
    const preReadChapters = hasSourceGuard
      ? await prisma.chapter.findMany({
          where: { novelId },
          select: { id: true, order: true, content: true },
        })
      : [];
    const expectedUpstream = hasSourceGuard && options.sourceChapterId
      ? buildPayoffUpstreamSnapshot(preReadChapters, options.sourceChapterId)
      : null;
    if (
      hasSourceGuard
      && typeof options.chapterOrder === "number"
      && expectedUpstream
      && expectedUpstream.sourceOrder !== null
      && expectedUpstream.sourceOrder !== options.chapterOrder
    ) {
      throw new StaleChapterSourceError("__payoff_upstream_order_changed__");
    }
    const effectiveOptions: PayoffLedgerSyncOptions = (
      hasSourceGuard && expectedUpstream?.sourceOrder !== null && expectedUpstream?.sourceOrder !== undefined
        ? { ...options, chapterOrder: expectedUpstream.sourceOrder }
        : options
    );
    let activeWindowedLedgerKeys: Set<string> | null = null;
    try {
      const {
        promptInput,
        chapterOrder,
        latestSnapshotId,
        windowedLedgerKeys = new Set<string>(),
        retiredLedgerKeys = new Set<string>(),
        foldedTouchedTitles = new Set<string>(),
      } = await this.buildSyncPromptInput(novelId, effectiveOptions, existingRows);
      activeWindowedLedgerKeys = windowedLedgerKeys;
      const upstreamDependencies = hasSourceGuard && options.sourceChapterId
        ? preReadChapters
            .filter((ch) => (
              ch.id !== options.sourceChapterId
              && (expectedUpstream?.sourceOrder !== null
                ? ch.order < (expectedUpstream?.sourceOrder ?? 0)
                : typeof chapterOrder === "number" ? ch.order < chapterOrder : true)
            ))
            .map((ch) => ({
              chapterId: ch.id,
              contentHash: buildContentHash(ch.content ?? ""),
            }))
        : [];
      const result = await runStructuredPrompt({
        asset: payoffLedgerSyncPrompt,
        promptInput,
        options: {
          provider: options.provider,
          model: options.model,
          temperature: options.temperature ?? 0.2,
          signal: options.signal,
        },
      });
      options.signal?.throwIfAborted();
      const now = new Date();
      const resolvedItemsByKey = new Map<string, typeof result.output.items[number]>();
      for (const rawItem of result.output.items) {
        const sanitizedItem = sanitizePayoffLedgerSyncItem(rawItem);
        const ledgerKey = resolvePayoffLedgerSyncLedgerKey(sanitizedItem, existingRows);
        resolvedItemsByKey.set(ledgerKey, {
          ...sanitizedItem,
          ledgerKey,
        });
      }
      const resolvedItems = Array.from(resolvedItemsByKey.values());
      const outputByKey = new Map(resolvedItems.map((item) => [item.ledgerKey, item]));
      const supersededBookContractLedgerKeys = resolveSupersededBookContractLedgerKeys({
        activeBookContractRefIds: (promptInput.bookContractPayoffs ?? []).map((item) => item.refId),
        existingItems: existingRows.map((row) => ({
          ledgerKey: row.ledgerKey,
          currentStatus: row.currentStatus,
          sourceRefs: safeParseJson(row.sourceRefsJson, []),
        })),
        resolvedItems: resolvedItems.map((item) => ({
          ledgerKey: item.ledgerKey,
          sourceRefs: item.sourceRefs,
        })),
      });
      const chapterLookup = createNovelChapterReferenceLookup(await prisma.chapter.findMany({
        where: { novelId },
        select: {
          id: true,
          order: true,
        },
      }));

      const persist = async () => {
        return prisma.$transaction(async (tx) => {
          if (!hasSourceGuard) {
            await lockProjectionSourceRow(tx, "novel", novelId, novelId);
          }
          const currentLedgerRows = typeof tx.payoffLedgerItem?.findMany === "function"
            ? await tx.payoffLedgerItem.findMany({
                where: { novelId },
                orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
              })
            : await this.loadLedgerRows(novelId);
          if (buildPayoffLedgerVersionFingerprint(currentLedgerRows) !== expectedLedgerVersion) {
            throw new PayoffLedgerConcurrentUpdateError();
          }
          if (hasSourceGuard && options.sourceChapterId && expectedUpstream && typeof tx.chapter?.findMany === "function") {
            const currentChapters = await tx.chapter.findMany({
              where: { novelId },
              select: { id: true, order: true, content: true },
            });
            const currentUpstream = buildPayoffUpstreamSnapshot(currentChapters, options.sourceChapterId);
            if (
              currentUpstream.sourceOrder !== expectedUpstream.sourceOrder
              || currentUpstream.upstreamSignature !== expectedUpstream.upstreamSignature
            ) {
              throw new StaleChapterSourceError("__payoff_upstream_order_changed__");
            }
          }
          const writtenLedgerKeys = new Set<string>();
          for (const item of resolvedItems) {
            const previous = existingRows.find((row) => row.ledgerKey === item.ledgerKey);
            if (retiredLedgerKeys.has(item.ledgerKey) || (previous && isUserRetiredPayoff(previous.evidenceJson))) {
              continue;
            }
            // Enforce strict write boundary: existing out-of-window rows whose evidence was NOT
            // supplied to Stage 2 must not be mutated unless touched in current folded foreshadows.
            if (
              previous
              && windowedLedgerKeys.size > 0
              && !windowedLedgerKeys.has(item.ledgerKey)
              && !foldedTouchedTitles.has(previous.title.trim().toLowerCase())
              && !foldedTouchedTitles.has(item.title.trim().toLowerCase())
            ) {
              continue;
            }
            writtenLedgerKeys.add(item.ledgerKey);
            const normalizedChapterRefs = normalizePayoffLedgerPromptChapterRefs({
              item,
              previous,
              lookup: chapterLookup,
              currentChapterOrder: chapterOrder,
              sourceChapterId: options.sourceChapterId,
            });
            const mergedEvidenceJson = mergePayoffEvidenceWithHostMetadata({
              nextPublicEvidence: normalizedChapterRefs.evidence,
              previousRawEvidenceJson: previous?.evidenceJson ?? null,
            });
            const riskSignals = clearStaleRiskSignal(dedupeRiskSignals(item.riskSignals.map((signal) => ({
              code: signal.code,
              severity: signal.severity,
              summary: signal.summary,
            }))));
            await tx.payoffLedgerItem.upsert({
              where: {
                novelId_ledgerKey: {
                  novelId,
                  ledgerKey: item.ledgerKey,
                },
              },
              create: {
                novelId,
                ledgerKey: item.ledgerKey,
                title: item.title,
                summary: item.summary,
                scopeType: item.scopeType,
                currentStatus: item.currentStatus,
                targetStartChapterOrder: item.targetStartChapterOrder ?? null,
                targetEndChapterOrder: item.targetEndChapterOrder ?? null,
                firstSeenChapterOrder: item.firstSeenChapterOrder ?? null,
                lastTouchedChapterOrder: item.lastTouchedChapterOrder ?? null,
                lastTouchedChapterId: normalizedChapterRefs.lastTouchedChapterId,
                setupChapterId: normalizedChapterRefs.setupChapterId,
                payoffChapterId: normalizedChapterRefs.payoffChapterId,
                lastSnapshotId: latestSnapshotId ?? previous?.lastSnapshotId ?? null,
                sourceRefsJson: serializeLedgerJson(normalizedChapterRefs.sourceRefs),
                evidenceJson: mergedEvidenceJson,
                riskSignalsJson: serializeLedgerJson(riskSignals),
                statusReason: item.statusReason?.trim() || null,
                confidence: item.confidence ?? null,
                updatedAt: now,
              },
              update: {
                title: item.title,
                summary: item.summary,
                scopeType: item.scopeType,
                currentStatus: item.currentStatus,
                targetStartChapterOrder: item.targetStartChapterOrder ?? null,
                targetEndChapterOrder: item.targetEndChapterOrder ?? null,
                firstSeenChapterOrder: item.firstSeenChapterOrder ?? previous?.firstSeenChapterOrder ?? null,
                lastTouchedChapterOrder: item.lastTouchedChapterOrder ?? previous?.lastTouchedChapterOrder ?? null,
                lastTouchedChapterId: normalizedChapterRefs.lastTouchedChapterId,
                setupChapterId: normalizedChapterRefs.setupChapterId,
                payoffChapterId: normalizedChapterRefs.payoffChapterId,
                lastSnapshotId: latestSnapshotId ?? previous?.lastSnapshotId ?? null,
                sourceRefsJson: serializeLedgerJson(normalizedChapterRefs.sourceRefs),
                evidenceJson: mergedEvidenceJson,
                riskSignalsJson: serializeLedgerJson(riskSignals),
                statusReason: item.statusReason?.trim() || null,
                confidence: item.confidence ?? null,
                updatedAt: now,
              },
            });
          }

          for (const row of existingRows) {
            if (retiredLedgerKeys.has(row.ledgerKey) || isUserRetiredPayoff(row.evidenceJson)) {
              continue;
            }
            if (supersededBookContractLedgerKeys.has(row.ledgerKey)) {
              const riskSignals = dedupeRiskSignals([
                ...clearStaleRiskSignal(safeParseJson(row.riskSignalsJson, [])),
                {
                  code: "source_superseded",
                  severity: "low",
                  summary: "Book Contract 阶段回报已修改或移除，这条旧承诺已退出当前执行义务。",
                  stale: true,
                },
              ]);
              await tx.payoffLedgerItem.update({
                where: { id: row.id },
                data: {
                  currentStatus: "failed",
                  riskSignalsJson: serializeLedgerJson(riskSignals),
                  statusReason: "Book Contract 来源已被新的阶段回报替换或移除。",
                  updatedAt: now,
                },
              });
              continue;
            }
            if (
              outputByKey.has(row.ledgerKey)
              || row.currentStatus === "paid_off"
              || row.currentStatus === "failed"
              || !windowedLedgerKeys.has(row.ledgerKey)
            ) {
              continue;
            }
            const staleSignals = appendStaleRiskSignal(
              safeParseJson(row.riskSignalsJson, [] as Array<{ code: string; severity: "low" | "medium" | "high" | "critical"; summary: string; stale?: boolean; }>),
              "本轮 AI 对账没有再次命中这条伏笔，已保留旧账本并标记为 stale，等待下一次同步确认。",
            );
            await tx.payoffLedgerItem.update({
              where: { id: row.id },
              data: {
                riskSignalsJson: serializeLedgerJson(staleSignals),
                updatedAt: now,
              },
            });
          }

          const rows = typeof tx.payoffLedgerItem?.findMany === "function"
            ? await tx.payoffLedgerItem.findMany({
                where: { novelId },
                orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
              })
            : await this.loadLedgerRows(novelId);
          const items = rows.map(mapPayoffLedgerRow);
          const scopedConflictKeys = new Set<string>([
            ...windowedLedgerKeys,
            ...writtenLedgerKeys,
          ]);
          await this.syncLedgerOpenConflicts(novelId, items, scopedConflictKeys, tx);
          await options.onBeforeCommit?.();
          return buildPayoffLedgerResponse(items, chapterOrder);
        });
      };
      return options.expectedContentHash && options.sourceChapterId
        ? await runWithChapterSource({
          novelId,
          chapterId: options.sourceChapterId,
          contentHash: options.expectedContentHash,
          signal: options.signal,
          sideEffectFence: options.sideEffectFence,
          lockNovelRow: true,
          dependencies: upstreamDependencies,
        }, persist)
        : await persist();
    } catch (error) {
      options.signal?.throwIfAborted();
      if (
        error instanceof StaleChapterSourceError
        || error instanceof SideEffectLeaseLostError
        || error instanceof PayoffLedgerConcurrentUpdateError
      ) {
        throw error;
      }
      if (options.expectedContentHash) throw error;
      if (existingRows.length > 0) {
        const markedRows = await prisma.$transaction(async (tx) => {
          await lockProjectionSourceRow(tx, "novel", novelId, novelId);
          const currentRows = typeof tx.payoffLedgerItem?.findMany === "function"
            ? await tx.payoffLedgerItem.findMany({
                where: { novelId },
                orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
              })
            : await this.loadLedgerRows(novelId);
          if (buildPayoffLedgerVersionFingerprint(currentRows) !== expectedLedgerVersion) {
            throw new PayoffLedgerConcurrentUpdateError();
          }
          for (const row of currentRows) {
            if (
              isUserRetiredPayoff(row.evidenceJson)
              || row.currentStatus === "paid_off"
              || row.currentStatus === "failed"
              || (activeWindowedLedgerKeys && !activeWindowedLedgerKeys.has(row.ledgerKey))
            ) {
              continue;
            }
            const staleSignals = appendStaleRiskSignal(
              safeParseJson(row.riskSignalsJson, [] as Array<{ code: string; severity: "low" | "medium" | "high" | "critical"; summary: string; stale?: boolean; }>),
              "伏笔账本同步失败，已保留上次成功结果。",
            );
            await tx.payoffLedgerItem.update({
              where: { id: row.id },
              data: {
                riskSignalsJson: serializeLedgerJson(staleSignals),
              },
            });
          }
          return typeof tx.payoffLedgerItem?.findMany === "function"
            ? tx.payoffLedgerItem.findMany({
                where: { novelId },
                orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
              })
            : currentRows;
        });
        return buildPayoffLedgerResponse(markedRows.map(mapPayoffLedgerRow), options.chapterOrder);
      }
      throw error;
    }
  }

  buildSyntheticAuditReports(novelId: string, chapterId: string, chapterOrder: number, ledger: PayoffLedgerResponse): AuditReport[] {
    const issues = buildSyntheticPayoffIssues(ledger.items, chapterOrder);
    if (issues.length === 0) {
      return [];
    }
    const reportId = `payoff-ledger:${novelId}:${chapterId}`;
    const now = new Date().toISOString();
    return [{
      id: reportId,
      novelId,
      chapterId,
      auditType: "plot",
      overallScore: null,
      summary: "系统根据伏笔账本补充了需要继续跟踪的兑现风险。",
      legacyScoreJson: null,
      issues: issues.map((issue) => ({
        id: `${reportId}:${issue.ledgerKey}:${issue.code}`,
        reportId,
        auditType: "plot",
        severity: issue.severity,
        code: issue.code,
        description: issue.description,
        evidence: issue.evidence,
        fixSuggestion: issue.fixSuggestion,
        status: "open",
        createdAt: now,
        updatedAt: now,
      })),
      createdAt: now,
      updatedAt: now,
    }];
  }
}

export const payoffLedgerSyncService = new PayoffLedgerSyncService();
