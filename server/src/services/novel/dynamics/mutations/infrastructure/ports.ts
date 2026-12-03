import type { NovelContextService } from "../../../NovelContextService";

import type { NovelVolumeService } from "../../../volume/NovelVolumeService";

export type NovelContextCharacterPort = Pick<NovelContextService, "createCharacter">;

export type NovelContextServiceFactory = () => NovelContextCharacterPort;

export type VolumeWorkspacePort = Pick<NovelVolumeService, "getVolumes">;

export type VolumeWorkspaceServiceFactory = () => VolumeWorkspacePort;

export function createNovelContextService(): NovelContextCharacterPort {
  const { NovelContextService: Service } = require("../../../NovelContextService") as typeof import("../../../NovelContextService");
  return new Service();
}

export function createVolumeWorkspaceService(): VolumeWorkspacePort {
  const { NovelVolumeService: Service } = require("../../../volume/NovelVolumeService") as typeof import("../../../volume/NovelVolumeService");
  return new Service();
}
