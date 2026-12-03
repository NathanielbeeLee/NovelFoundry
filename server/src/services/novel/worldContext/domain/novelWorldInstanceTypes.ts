import { createHash } from "node:crypto";
import type { StoryWorldSlice } from "@novelfoundry/shared/types/storyWorldSlice";
import type { WorldBindingSupport, WorldStructuredData } from "@novelfoundry/shared/types/world";
import type {
  NovelWorldAssetSummary,
  NovelWorldHandbook,
  NovelWorldSyncRecordSummary,
  NovelWorldSyncSection,
} from "@novelfoundry/shared/types/novelWorld";
import { serializeNovelWorldAssetRows } from "../novelWorldAssets";
import { buildNovelWorldHandbook } from "../novelWorldProjection";
import { parseSyncPendingChanges } from "../novelWorldSyncPending";
import { normalizeStoryWorldSlice } from "../../storyWorldSlice/storyWorldSlicePersistence";

export interface NovelWorldInstanceRow {
  id: string;
  novelId: string;
  sourceWorldId: string | null;
  sourceType: string;
  title: string | null;
  coverSummary: string | null;
  structuredDataJson: string | null;
  bindingContractJson: string | null;
  storySliceJson: string | null;
  storySliceOverridesJson: string | null;
  storySliceSchemaVersion: number;
  storySliceBuiltAt: Date | string | null;
  storySliceDigest: string | null;
  syncEnabled: boolean;
  syncDirection: string;
  syncBaseVersion: number | null;
  lastSyncedAt: Date | string | null;
  syncPendingChangesJson: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface NovelWorldInstanceView {
  hasNovelWorld: boolean;
  novelWorld: {
    id: string;
    novelId: string;
    sourceWorldId: string | null;
    sourceType: string;
    title: string | null;
    coverSummary: string | null;
    syncEnabled: boolean;
    syncDirection: string;
    syncBaseVersion: number | null;
    lastSyncedAt: string | null;
    syncPendingChangeCount: number;
    syncPendingSections: NovelWorldSyncSection[];
    syncPendingSummary: string | null;
    hasStructuredData: boolean;
    hasStorySlice: boolean;
    storySliceBuiltAt: string | null;
    createdAt: string;
    updatedAt: string;
  } | null;
  handbook?: NovelWorldHandbook | null;
  assets: NovelWorldAssetSummary[];
  syncHistory: NovelWorldSyncRecordSummary[];
}

export interface LegacyNovelWorldSourceRow {
  novelId: string;
  worldId: string | null;
  storyWorldSliceJson: string | null;
  storyWorldSliceOverridesJson: string | null;
  storyWorldSliceSchemaVersion: number;
  novelCreatedAt: Date | string;
  novelUpdatedAt: Date | string;
  worldName: string | null;
  worldSummary: string | null;
  structureJson: string | null;
  bindingSupportJson: string | null;
  worldVersion: number | null;
}

export function buildGeneratedOpeningWorldSlice(input: {
  novelId: string;
  worldId: string;
  worldUpdatedAt: string;
  storyInput: string;
  structure: WorldStructuredData;
  bindingSupport: WorldBindingSupport;
}): StoryWorldSlice {
  const storyInputDigest = createHash("sha256").update(input.storyInput).digest("hex");
  return normalizeStoryWorldSlice({
    raw: {
      coreWorldFrame: input.structure.profile.summary || input.structure.profile.identity,
      appliedRules: input.structure.rules.axioms.slice(0, 4).map((item) => ({
        id: item.id,
        whyItMatters: "这是开篇人物行动必须遵守的世界规则。",
      })),
      activeForces: input.structure.forces.slice(0, 4).map((item) => ({
        id: item.id,
        roleInStory: "这是开篇会直接施加行动压力的势力。",
        pressure: item.pressure,
      })),
      activeLocations: input.structure.locations.slice(0, 4).map((item, index) => ({
        id: item.id,
        storyUse: index === 0 ? "开篇主要故事舞台。" : "开篇可进入或产生冲突的地点。",
        risk: item.risk,
      })),
      conflictCandidates: input.bindingSupport.compatibleConflicts.slice(0, 4),
      pressureSources: input.bindingSupport.highPressureForces.slice(0, 4),
      recommendedEntryPoints: input.bindingSupport.recommendedEntryPoints.slice(0, 4),
      forbiddenCombinations: input.bindingSupport.forbiddenCombinations,
      storyScopeBoundary: "开篇只使用当前切片中的规则、势力和地点；远期世界细节按正文需要再补齐。",
    },
    storyId: input.novelId,
    worldId: input.worldId,
    sourceWorldUpdatedAt: input.worldUpdatedAt,
    storyInputDigest,
    builtFromStructuredData: true,
    builderMode: "story_macro",
    structure: input.structure,
    bindingSupport: input.bindingSupport,
    overrides: {},
  });
}

export function serializeNovelWorldInstanceView(
  row: NovelWorldInstanceRow | null,
  assets: NovelWorldAssetSummary[] = serializeNovelWorldAssetRows([]),
  syncHistory: NovelWorldSyncRecordSummary[] = [],
): NovelWorldInstanceView {
  if (!row) {
    return {
      hasNovelWorld: false,
      novelWorld: null,
      handbook: null,
      assets: [],
      syncHistory: [],
    };
  }
  const syncPending = parseSyncPendingChanges(row.syncPendingChangesJson);
  return {
    hasNovelWorld: true,
    novelWorld: {
      id: row.id,
      novelId: row.novelId,
      sourceWorldId: row.sourceWorldId,
      sourceType: row.sourceType,
      title: row.title,
      coverSummary: row.coverSummary,
      syncEnabled: row.syncEnabled,
      syncDirection: row.syncDirection,
      syncBaseVersion: row.syncBaseVersion,
      lastSyncedAt: row.lastSyncedAt ? new Date(row.lastSyncedAt).toISOString() : null,
      syncPendingChangeCount: syncPending.differenceCount,
      syncPendingSections: syncPending.sections,
      syncPendingSummary: syncPending.summary,
      hasStructuredData: Boolean(row.structuredDataJson?.trim()),
      hasStorySlice: Boolean(row.storySliceJson?.trim()),
      storySliceBuiltAt: row.storySliceBuiltAt ? new Date(row.storySliceBuiltAt).toISOString() : null,
      createdAt: new Date(row.createdAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
    },
    handbook: buildNovelWorldHandbook(row),
    assets,
    syncHistory,
  };
}
