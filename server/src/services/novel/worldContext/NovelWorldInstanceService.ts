import type { StoryWorldSlice } from "@novelfoundry/shared/types/storyWorldSlice";
import type {
  NovelWorldSyncDiff,
  NovelWorldSyncInput,
} from "@novelfoundry/shared/types/novelWorld";
import { listNovelWorldSyncRecords } from "./novelWorldSyncRecords";
import { NovelWorldSyncService } from "./NovelWorldSyncService";
import {
  serializeNovelWorldInstanceView,
  type NovelWorldInstanceRow,
  type NovelWorldInstanceView,
} from "./domain/novelWorldInstanceTypes";
import { NovelWorldInstanceRepository } from "./infrastructure/NovelWorldInstanceRepository";
import {
  generateNovelWorldFromTheme,
  type GenerateNovelWorldFromThemeInput,
} from "./application/NovelWorldThemeGenerator";

export type { NovelWorldInstanceRow, NovelWorldInstanceView } from "./domain/novelWorldInstanceTypes";

export class NovelWorldInstanceService {
  private readonly repository = new NovelWorldInstanceRepository();
  private readonly syncService = new NovelWorldSyncService((novelId) => this.ensureFromLegacyNovel(novelId));

  async getByNovelId(novelId: string): Promise<NovelWorldInstanceRow | null> {
    return this.repository.getByNovelId(novelId);
  }

  async getNovelWorldView(novelId: string): Promise<NovelWorldInstanceView> {
    const row = await this.ensureFromLegacyNovel(novelId);
    return serializeNovelWorldInstanceView(
      row,
      await this.repository.listAssetSummaries(row),
      await listNovelWorldSyncRecords(row?.id),
    );
  }

  async ensureFromLegacyNovel(novelId: string): Promise<NovelWorldInstanceRow | null> {
    return this.repository.ensureFromLegacyNovel(novelId);
  }

  async persistStorySlice(
    novelId: string,
    slice: StoryWorldSlice | null,
    overridesJson?: string | null,
  ): Promise<void> {
    return this.repository.persistStorySlice(novelId, slice, overridesJson);
  }

  async importFromWorldLibrary(input: {
    novelId: string;
    worldId: string;
    syncEnabled?: boolean;
    syncDirection?: "push" | "pull" | "bidirectional" | "none";
  }): Promise<NovelWorldInstanceView> {
    await this.repository.upsertImportedWorld(input);
    return this.getNovelWorldView(input.novelId);
  }

  async generateFromNovelTheme(input: GenerateNovelWorldFromThemeInput): Promise<NovelWorldInstanceView> {
    await generateNovelWorldFromTheme(this.repository, input);
    return this.getNovelWorldView(input.novelId);
  }

  async getSyncDiff(novelId: string): Promise<NovelWorldSyncDiff> {
    return this.syncService.getSyncDiff(novelId);
  }

  async syncWithLibrary(novelId: string, input: NovelWorldSyncInput): Promise<NovelWorldSyncDiff> {
    return this.syncService.syncWithLibrary(novelId, input);
  }
}
