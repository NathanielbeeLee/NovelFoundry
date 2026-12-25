import { z } from "zod";
import { chapterPayoffPlanSchema } from "@novelfoundry/shared/types/canonicalState";
import type { VolumeCountRange } from "@novelfoundry/shared/types/novel";
import {
  getVolumeBeatRoleLabel,
  isVolumeBeatSlotKey,
  listMissingRequiredVolumeBeatKeys,
  VOLUME_BEAT_OPTIONAL_SLOT_KEYS,
  VOLUME_BEAT_REQUIRED_SLOT_KEYS,
  VOLUME_BEAT_SLOT_DEFINITIONS,
} from "@novelfoundry/shared/types/volumeBeatSlots";
import { MAX_VOLUME_COUNT } from "@novelfoundry/shared/types/volumePlanning";
import {
  normalizeBeatPayload,
  normalizeBeatSheetPayload,
  normalizeChapterBeatBlockPayload,
  normalizeChapterListItemPayload,
  normalizeRebalanceDecisionPayload,
  normalizeRebalancePayload,
} from "./volumeSchemaNormalizers";

const generatedVolumeSkeletonSchema = z.object({
  title: z.string().trim().min(1).max(32),
  summary: z.string().trim().max(240).optional().nullable(),
  openingHook: z.string().trim().min(1).max(160),
  mainPromise: z.string().trim().min(1).max(160),
  primaryPressureSource: z.string().trim().min(1).max(160),
  coreSellingPoint: z.string().trim().min(1).max(160),
  escalationMode: z.string().trim().min(1).max(160),
  protagonistChange: z.string().trim().min(1).max(160),
  midVolumeRisk: z.string().trim().min(1).max(160),
  climax: z.string().trim().min(1).max(160),
  payoffType: z.string().trim().min(1).max(120),
  nextVolumeHook: z.string().trim().min(1).max(160),
  resetPoint: z.string().trim().max(160).optional().nullable(),
  openPayoffs: z.array(z.string().trim().min(1).max(120)).max(8).default([]),
});

const generatedChapterListItemSchema = z.object({
  title: z.string().trim().min(1).max(32),
  summary: z.string().trim().min(1).max(240),
  payoffRefs: z.array(z.string().trim().min(1).max(160)).max(8).default([]),
  payoffPlans: z.array(chapterPayoffPlanSchema).max(6).default([]),
});

const generatedChapterBeatBlockItemSchema = z.preprocess((raw) => normalizeChapterListItemPayload(raw), z.object({
  title: z.string().trim().min(1).max(32),
  summary: z.string().trim().min(1).max(240),
  beatKey: z.string().trim().min(1).max(64),
  payoffRefs: z.array(z.string().trim().min(1).max(160)).max(8).default([]),
  payoffPlans: z.array(chapterPayoffPlanSchema).max(6).default([]),
}));

const generatedVolumeStrategyVolumeSchema = z.object({
  sortOrder: z.number().int().min(1),
  planningMode: z.enum(["hard", "soft"]),
  roleLabel: z.string().trim().min(1),
  coreReward: z.string().trim().min(1),
  escalationFocus: z.string().trim().min(1),
  uncertaintyLevel: z.enum(["low", "medium", "high"]),
});

const generatedVolumeUncertaintySchema = z.object({
  targetType: z.enum(["book", "volume", "beat_sheet", "chapter_list"]),
  targetRef: z.string().trim().min(1),
  level: z.enum(["low", "medium", "high"]),
  reason: z.string().trim().min(1),
});

const volumeBeatSlotKeySchema = z.enum([
  ...VOLUME_BEAT_REQUIRED_SLOT_KEYS,
  ...VOLUME_BEAT_OPTIONAL_SLOT_KEYS,
]);

const generatedVolumeBeatSchema = z.preprocess(normalizeBeatPayload, z.object({
  key: volumeBeatSlotKeySchema,
  label: z.string().trim().min(1),
  title: z.string().trim().min(1).max(16).nullable().optional(),
  summary: z.string().trim().min(1).max(240),
  chapterSpanHint: z.string().trim().min(1).max(32),
  mustDeliver: z.array(z.string().trim().min(1).max(160)).min(1).max(6),
}));

const generatedVolumeCritiqueIssueSchema = z.object({
  targetRef: z.string().trim().min(1),
  severity: z.enum(["low", "medium", "high"]),
  title: z.string().trim().min(1),
  detail: z.string().trim().min(1),
});

const generatedVolumeRebalanceDecisionSchema = z.preprocess(normalizeRebalanceDecisionPayload, z.object({
  anchorVolumeId: z.string().trim().min(1),
  affectedVolumeId: z.string().trim().min(1),
  direction: z.enum(["pull_forward", "push_back", "tighten_current", "expand_adjacent", "hold"]),
  severity: z.enum(["low", "medium", "high"]),
  summary: z.string().trim().min(1),
  actions: z.array(z.string().trim().min(1)).min(1).max(5),
}));

export function createBookVolumeSkeletonSchema(exactVolumeCount?: number) {
  return z.object({
    volumes: typeof exactVolumeCount === "number"
      ? z.array(generatedVolumeSkeletonSchema).length(exactVolumeCount)
      : z.array(generatedVolumeSkeletonSchema).min(1).max(MAX_VOLUME_COUNT),
  });
}

export function createVolumeChapterListSchema(exactChapterCount?: number) {
  return z.object({
    chapters: typeof exactChapterCount === "number"
      ? z.array(generatedChapterListItemSchema).length(exactChapterCount)
      : z.array(generatedChapterListItemSchema).min(1).max(80),
  });
}

export function createVolumeChapterBeatBlockSchema(config: {
  exactChapterCount?: number;
  expectedBeatKey?: string;
  expectedBeatLabel?: string | null;
} = {}) {
  const { exactChapterCount, expectedBeatKey, expectedBeatLabel } = config;
  return z.preprocess(
    (raw) => normalizeChapterBeatBlockPayload(raw, { expectedBeatKey, expectedBeatLabel }),
    z.object({
      beatKey: z.string().trim().min(1),
      beatLabel: z.string().trim().min(1),
      chapterCount: z.number().int().min(1),
      chapters: typeof exactChapterCount === "number"
        ? z.array(generatedChapterBeatBlockItemSchema).length(exactChapterCount)
        : z.array(generatedChapterBeatBlockItemSchema).min(1).max(24),
    }).superRefine((value, ctx) => {
      if (value.chapterCount !== value.chapters.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["chapterCount"],
          message: "chapterCount 必须与 chapters.length 完全一致。",
        });
      }
      if (expectedBeatKey && value.beatKey !== expectedBeatKey) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["beatKey"],
          message: `beatKey 必须严格等于 ${expectedBeatKey}。`,
        });
      }
      if (expectedBeatLabel && value.beatLabel !== expectedBeatLabel) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["beatLabel"],
          message: `beatLabel 必须严格等于 ${expectedBeatLabel}。`,
        });
      }
      if (expectedBeatKey) {
        value.chapters.forEach((chapter, index) => {
          if (chapter.beatKey !== expectedBeatKey) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["chapters", index, "beatKey"],
              message: `第 ${index + 1} 条章节的 beatKey 必须严格等于 ${expectedBeatKey}。`,
            });
          }
        });
      }
    }),
  );
}

export function createVolumeStrategySchema(config: {
  maxVolumeCount?: number;
  allowedVolumeCountRange?: VolumeCountRange | null;
  decisionVolumeCountRange?: VolumeCountRange | null;
  fixedRecommendedVolumeCount?: number | null;
  hardPlannedVolumeRange?: VolumeCountRange | null;
} = {}) {
  const maxVolumeCount = config.maxVolumeCount ?? MAX_VOLUME_COUNT;
  const allowedVolumeCountRange = config.allowedVolumeCountRange ?? {
    min: 1,
    max: maxVolumeCount,
  };
  const decisionVolumeCountRange = config.decisionVolumeCountRange ?? allowedVolumeCountRange;
  const fixedRecommendedVolumeCount = typeof config.fixedRecommendedVolumeCount === "number"
    ? config.fixedRecommendedVolumeCount
    : null;
  const hardPlannedVolumeRange = config.hardPlannedVolumeRange ?? {
    min: 1,
    max: maxVolumeCount,
  };
  const recommendedVolumeCountRange = fixedRecommendedVolumeCount === null
    ? decisionVolumeCountRange
    : allowedVolumeCountRange;

  return z.object({
    recommendedVolumeCount: z.number().int().min(recommendedVolumeCountRange.min).max(recommendedVolumeCountRange.max),
    hardPlannedVolumeCount: z.number().int().min(hardPlannedVolumeRange.min).max(hardPlannedVolumeRange.max),
    readerRewardLadder: z.string().trim().min(1),
    escalationLadder: z.string().trim().min(1),
    midpointShift: z.string().trim().min(1),
    notes: z.string().trim().min(1),
    volumes: z.array(generatedVolumeStrategyVolumeSchema).min(1).max(maxVolumeCount),
    uncertainties: z.array(generatedVolumeUncertaintySchema).max(maxVolumeCount).default([]),
  }).superRefine((value, ctx) => {
    if (fixedRecommendedVolumeCount !== null && value.recommendedVolumeCount !== fixedRecommendedVolumeCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["recommendedVolumeCount"],
        message: `recommendedVolumeCount 必须严格等于 ${fixedRecommendedVolumeCount}。`,
      });
    }

    if (value.hardPlannedVolumeCount > value.recommendedVolumeCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["hardPlannedVolumeCount"],
        message: "hardPlannedVolumeCount 不能大于 recommendedVolumeCount。",
      });
    }

    if (value.volumes.length !== value.recommendedVolumeCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["volumes"],
        message: "volumes 数量必须与 recommendedVolumeCount 完全一致。",
      });
    }

    value.volumes.forEach((volume, index) => {
      const expectedSortOrder = index + 1;
      if (volume.sortOrder !== expectedSortOrder) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["volumes", index, "sortOrder"],
          message: `volumes[${index}].sortOrder 必须按 1..N 连续递增，当前应为 ${expectedSortOrder}。`,
        });
      }

      const expectedPlanningMode = index < value.hardPlannedVolumeCount ? "hard" : "soft";
      if (volume.planningMode !== expectedPlanningMode) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["volumes", index, "planningMode"],
          message: `前 ${value.hardPlannedVolumeCount} 卷必须为 ${index < value.hardPlannedVolumeCount ? "\"hard\"" : "\"soft\""} 规划模式。`,
        });
      }
    });
  });
}

export function createVolumeStrategyCritiqueSchema() {
  return z.object({
    overallRisk: z.enum(["low", "medium", "high"]),
    summary: z.string().trim().min(1),
    issues: z.array(generatedVolumeCritiqueIssueSchema).max(MAX_VOLUME_COUNT).default([]),
    recommendedActions: z.array(z.string().trim().min(1)).max(8).default([]),
  });
}

export function createVolumeBeatSheetSchema() {
  return z.preprocess(normalizeBeatSheetPayload, z.object({
    beats: z.array(generatedVolumeBeatSchema).min(6).max(8),
  }).superRefine((value, ctx) => {
    const keys = value.beats.map((beat) => beat.key);
    const missingRequired = listMissingRequiredVolumeBeatKeys(keys);
    if (missingRequired.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["beats"],
        message: `节奏板缺少必需职能：${missingRequired.map((key) => getVolumeBeatRoleLabel(key)).join("、")}。`,
      });
    }

    const seen = new Set<string>();
    value.beats.forEach((beat, index) => {
      if (seen.has(beat.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["beats", index, "key"],
          message: `节奏职能 key 重复：${beat.key}。`,
        });
      }
      seen.add(beat.key);

      const expectedLabel = getVolumeBeatRoleLabel(beat.key);
      if (beat.label !== expectedLabel) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["beats", index, "label"],
          message: `beats[${index}].label 必须是稳定职能名「${expectedLabel}」。`,
        });
      }

      if (!isVolumeBeatSlotKey(beat.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["beats", index, "key"],
          message: `beats[${index}].key 必须是受支持的节奏职能 key。`,
        });
      }
    });

    const orderByKey = new Map(VOLUME_BEAT_SLOT_DEFINITIONS.map((slot) => [slot.key, slot.order]));
    for (let index = 1; index < value.beats.length; index += 1) {
      const previousOrder = orderByKey.get(value.beats[index - 1].key) ?? 0;
      const currentOrder = orderByKey.get(value.beats[index].key) ?? 0;
      if (currentOrder < previousOrder) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["beats", index, "key"],
          message: "节奏职能顺序必须按开卷到卷尾推进，不能前后颠倒。",
        });
        break;
      }
    }
  }));
}

export function createVolumeRebalanceSchema() {
  return z.preprocess(normalizeRebalancePayload, z.object({
    decisions: z.array(generatedVolumeRebalanceDecisionSchema).max(4).default([]),
  }));
}
