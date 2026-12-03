import type { StoryWorldSlice } from "@novelfoundry/shared/types/storyWorldSlice";
import type { WorldBindingSupport, WorldStructuredData } from "@novelfoundry/shared/types/world";
import type { NovelWorldAssetSummary } from "@novelfoundry/shared/types/novelWorld";
import { prisma } from "../../../../db/prisma";
import { normalizeLayerStates } from "../../../world/worldServiceShared";
import { WORLD_STRUCTURE_SCHEMA_VERSION } from "../../../world/worldStructure";
import { serializeNovelWorldAssetRows, type WorldAssetRow } from "../novelWorldAssets";
import {
  buildGeneratedOpeningWorldSlice,
  type LegacyNovelWorldSourceRow,
  type NovelWorldInstanceRow,
} from "../domain/novelWorldInstanceTypes";

export class NovelWorldInstanceRepository {
  async getByNovelId(novelId: string): Promise<NovelWorldInstanceRow | null> {
    const rows = await prisma.$queryRaw<NovelWorldInstanceRow[]>`
      SELECT
        "id",
        "novelId",
        "sourceWorldId",
        "sourceType",
        "title",
        "coverSummary",
        "structuredDataJson",
        "bindingContractJson",
        "storySliceJson",
        "storySliceOverridesJson",
        "storySliceSchemaVersion",
        "storySliceBuiltAt",
        "storySliceDigest",
        "syncEnabled",
        "syncDirection",
        "syncBaseVersion",
        "lastSyncedAt",
        "syncPendingChangesJson",
        "createdAt",
        "updatedAt"
      FROM "NovelWorld"
      WHERE "novelId" = ${novelId}
      LIMIT 1
    `;
    return rows[0] ?? null;
  }

  async listAssetSummaries(row: NovelWorldInstanceRow | null): Promise<NovelWorldAssetSummary[]> {
    if (!row) {
      return [];
    }
    try {
      const rows = await prisma.$queryRaw<WorldAssetRow[]>`
        SELECT
          "id",
          "assetType",
          "title",
          "description",
          "status",
          "thumbnailUrl",
          "version",
          "renderDataJson",
          "updatedAt"
        FROM "WorldAsset"
        WHERE "novelWorldId" = ${row.id}
           OR (${row.sourceWorldId} IS NOT NULL AND "worldId" = ${row.sourceWorldId})
        ORDER BY "updatedAt" DESC
      `;
      return serializeNovelWorldAssetRows(rows);
    } catch {
      return serializeNovelWorldAssetRows([]);
    }
  }

  async ensureFromLegacyNovel(novelId: string): Promise<NovelWorldInstanceRow | null> {
    const existing = await this.getByNovelId(novelId);
    if (existing) {
      return existing;
    }

    const rows = await prisma.$queryRaw<LegacyNovelWorldSourceRow[]>`
      SELECT
        n."id" AS "novelId",
        n."worldId" AS "worldId",
        n."storyWorldSliceJson" AS "storyWorldSliceJson",
        n."storyWorldSliceOverridesJson" AS "storyWorldSliceOverridesJson",
        n."storyWorldSliceSchemaVersion" AS "storyWorldSliceSchemaVersion",
        n."createdAt" AS "novelCreatedAt",
        n."updatedAt" AS "novelUpdatedAt",
        w."name" AS "worldName",
        COALESCE(w."overviewSummary", w."description") AS "worldSummary",
        w."structureJson" AS "structureJson",
        w."bindingSupportJson" AS "bindingSupportJson",
        w."version" AS "worldVersion"
      FROM "Novel" n
      LEFT JOIN "World" w ON w."id" = n."worldId"
      WHERE n."id" = ${novelId}
      LIMIT 1
    `;
    const source = rows[0];
    if (!source) {
      throw new Error("小说不存在。");
    }
    if (!source.worldId && !source.storyWorldSliceJson && !source.storyWorldSliceOverridesJson) {
      return null;
    }

    const novelWorldId = `novel_world_${source.novelId}`;
    const sourceType = source.worldId ? "imported" : "manual";
    const storySliceBuiltAt = source.storyWorldSliceJson ? source.novelUpdatedAt : null;
    await prisma.$executeRaw`
      INSERT INTO "NovelWorld" (
        "id",
        "novelId",
        "sourceWorldId",
        "sourceType",
        "title",
        "coverSummary",
        "structuredDataJson",
        "bindingContractJson",
        "storySliceJson",
        "storySliceOverridesJson",
        "storySliceSchemaVersion",
        "storySliceBuiltAt",
        "storySliceDigest",
        "syncEnabled",
        "syncDirection",
        "syncBaseVersion",
        "createdAt",
        "updatedAt"
      ) VALUES (
        ${novelWorldId},
        ${source.novelId},
        ${source.worldId},
        ${sourceType},
        ${source.worldName},
        ${source.worldSummary},
        ${source.structureJson},
        ${source.bindingSupportJson},
        ${source.storyWorldSliceJson},
        ${source.storyWorldSliceOverridesJson},
        ${source.storyWorldSliceSchemaVersion},
        ${storySliceBuiltAt},
        ${null},
        ${false},
        ${"none"},
        ${source.worldVersion},
        ${source.novelCreatedAt},
        ${source.novelUpdatedAt}
      )
      ON CONFLICT ("novelId") DO NOTHING
    `;
    return this.getByNovelId(novelId);
  }

  async persistStorySlice(
    novelId: string,
    slice: StoryWorldSlice | null,
    overridesJson?: string | null,
  ): Promise<void> {
    const novelWorld = await this.ensureFromLegacyNovel(novelId);
    if (!novelWorld) {
      return;
    }
    const sliceJson = slice ? JSON.stringify(slice) : null;
    const builtAt = slice?.metadata.builtAt ?? null;
    const digest = slice?.metadata.storyInputDigest ?? null;
    await prisma.$executeRaw`
      UPDATE "NovelWorld"
      SET
        "storySliceJson" = ${sliceJson},
        "storySliceOverridesJson" = COALESCE(${overridesJson ?? null}, "storySliceOverridesJson"),
        "storySliceSchemaVersion" = ${slice?.metadata.schemaVersion ?? novelWorld.storySliceSchemaVersion},
        "storySliceBuiltAt" = ${builtAt},
        "storySliceDigest" = ${digest}
      WHERE "novelId" = ${novelId}
    `;
  }

  async upsertImportedWorld(input: {
    novelId: string;
    worldId: string;
    syncEnabled?: boolean;
    syncDirection?: "push" | "pull" | "bidirectional" | "none";
  }): Promise<void> {
    const world = await prisma.world.findUnique({
      where: { id: input.worldId },
      select: {
        id: true,
        name: true,
        description: true,
        overviewSummary: true,
        structureJson: true,
        bindingSupportJson: true,
        version: true,
      },
    });
    if (!world) {
      throw new Error("世界不存在。");
    }
    const novel = await prisma.novel.findUnique({
      where: { id: input.novelId },
      select: { id: true },
    });
    if (!novel) {
      throw new Error("小说不存在。");
    }

    const novelWorldId = `novel_world_${input.novelId}`;
    const syncEnabled = input.syncEnabled ?? false;
    const syncDirection = input.syncDirection ?? "none";

    await prisma.$transaction(async (tx) => {
      await tx.novel.update({
        where: { id: input.novelId },
        data: {
          worldId: world.id,
          storyWorldSliceJson: null,
          storyWorldSliceOverridesJson: null,
        },
      });
      await tx.$executeRaw`
        INSERT INTO "NovelWorld" (
          "id",
          "novelId",
          "sourceWorldId",
          "sourceType",
          "title",
          "coverSummary",
          "structuredDataJson",
          "bindingContractJson",
          "storySliceJson",
          "storySliceOverridesJson",
          "storySliceSchemaVersion",
          "storySliceBuiltAt",
          "storySliceDigest",
          "syncEnabled",
          "syncDirection",
          "syncBaseVersion",
          "createdAt",
          "updatedAt"
        ) VALUES (
          ${novelWorldId},
          ${input.novelId},
          ${world.id},
          ${"imported"},
          ${world.name},
          ${world.overviewSummary ?? world.description},
          ${world.structureJson},
          ${world.bindingSupportJson},
          ${null},
          ${null},
          ${1},
          ${null},
          ${null},
          ${syncEnabled},
          ${syncDirection},
          ${world.version},
          CURRENT_TIMESTAMP,
          CURRENT_TIMESTAMP
        )
        ON CONFLICT ("novelId") DO UPDATE SET
          "sourceWorldId" = EXCLUDED."sourceWorldId",
          "sourceType" = EXCLUDED."sourceType",
          "title" = EXCLUDED."title",
          "coverSummary" = EXCLUDED."coverSummary",
          "structuredDataJson" = EXCLUDED."structuredDataJson",
          "bindingContractJson" = EXCLUDED."bindingContractJson",
          "storySliceJson" = NULL,
          "storySliceOverridesJson" = NULL,
          "storySliceBuiltAt" = NULL,
          "storySliceDigest" = NULL,
          "syncEnabled" = EXCLUDED."syncEnabled",
          "syncDirection" = EXCLUDED."syncDirection",
          "syncBaseVersion" = EXCLUDED."syncBaseVersion",
          "updatedAt" = CURRENT_TIMESTAMP
      `;
    });
  }

  async persistGeneratedWorld(input: {
    novelId: string;
    title: string;
    coverSummary: string | null;
    worldType: string;
    structuredData: WorldStructuredData;
    bindingSupport: WorldBindingSupport;
    structuredFields: Record<string, unknown>;
    structuredDataJson: string;
    bindingContractJson: string;
    generationPolicyJson: string;
    generatedFromThemeJson: string;
    openingStoryInput: string;
  }): Promise<void> {
    const novelWorldId = `novel_world_${input.novelId}`;
    await prisma.$transaction(async (tx) => {
      const world = await tx.world.create({
        data: {
          name: input.title,
          description: (input.structuredFields.description as string | null | undefined) ?? input.coverSummary,
          worldType: input.worldType,
          templateKey: "custom",
          axioms: input.structuredFields.axioms as string | null | undefined,
          geography: input.structuredFields.geography as string | null | undefined,
          politics: input.structuredFields.politics as string | null | undefined,
          conflicts: input.structuredFields.conflicts as string | null | undefined,
          factions: input.structuredFields.factions as string | null | undefined,
          status: "draft",
          layerStates: JSON.stringify(normalizeLayerStates(undefined)),
          overviewSummary: (input.structuredFields.overviewSummary as string | null | undefined) ?? input.coverSummary,
          structureJson: input.structuredDataJson,
          bindingSupportJson: input.bindingContractJson,
          structureSchemaVersion: WORLD_STRUCTURE_SCHEMA_VERSION,
        },
      });
      const sourceWorldId = world.id;
      const savedToLibraryAt = new Date();
      const openingSlice = buildGeneratedOpeningWorldSlice({
        novelId: input.novelId,
        worldId: sourceWorldId,
        worldUpdatedAt: world.updatedAt.toISOString(),
        storyInput: input.openingStoryInput,
        structure: input.structuredData,
        bindingSupport: input.bindingSupport,
      });
      const openingSliceJson = JSON.stringify(openingSlice);
      await tx.worldSnapshot.create({
        data: {
          worldId: world.id,
          label: "novel-theme-generated",
          data: JSON.stringify(world),
        },
      });
      await tx.novel.update({
        where: { id: input.novelId },
        data: {
          worldId: sourceWorldId,
          storyWorldSliceJson: openingSliceJson,
          storyWorldSliceOverridesJson: null,
        },
      });
      await tx.$executeRaw`
        INSERT INTO "NovelWorld" (
          "id",
          "novelId",
          "sourceWorldId",
          "sourceType",
          "title",
          "coverSummary",
          "structuredDataJson",
          "bindingContractJson",
          "storySliceJson",
          "storySliceOverridesJson",
          "storySliceSchemaVersion",
          "storySliceBuiltAt",
          "storySliceDigest",
          "syncEnabled",
          "syncDirection",
          "syncBaseVersion",
          "generationPolicyJson",
          "generatedFromThemeJson",
          "savedToLibraryAt",
          "createdAt",
          "updatedAt"
        ) VALUES (
          ${novelWorldId},
          ${input.novelId},
          ${sourceWorldId},
          ${"generated"},
          ${input.title},
          ${input.coverSummary},
          ${input.structuredDataJson},
          ${input.bindingContractJson},
          ${openingSliceJson},
          ${null},
          ${1},
          ${savedToLibraryAt},
          ${openingSlice.metadata.storyInputDigest},
          ${true},
          ${"bidirectional"},
          ${1},
          ${input.generationPolicyJson},
          ${input.generatedFromThemeJson},
          ${savedToLibraryAt},
          CURRENT_TIMESTAMP,
          CURRENT_TIMESTAMP
        )
        ON CONFLICT ("novelId") DO UPDATE SET
          "sourceWorldId" = EXCLUDED."sourceWorldId",
          "sourceType" = EXCLUDED."sourceType",
          "title" = EXCLUDED."title",
          "coverSummary" = EXCLUDED."coverSummary",
          "structuredDataJson" = EXCLUDED."structuredDataJson",
          "bindingContractJson" = EXCLUDED."bindingContractJson",
          "storySliceJson" = EXCLUDED."storySliceJson",
          "storySliceOverridesJson" = NULL,
          "storySliceBuiltAt" = EXCLUDED."storySliceBuiltAt",
          "storySliceDigest" = EXCLUDED."storySliceDigest",
          "syncEnabled" = EXCLUDED."syncEnabled",
          "syncDirection" = EXCLUDED."syncDirection",
          "syncBaseVersion" = EXCLUDED."syncBaseVersion",
          "generationPolicyJson" = EXCLUDED."generationPolicyJson",
          "generatedFromThemeJson" = EXCLUDED."generatedFromThemeJson",
          "savedToLibraryAt" = EXCLUDED."savedToLibraryAt",
          "updatedAt" = CURRENT_TIMESTAMP
      `;
    });
  }
}
