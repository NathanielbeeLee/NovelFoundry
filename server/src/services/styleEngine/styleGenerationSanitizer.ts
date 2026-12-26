import type {
  ResolvedStyleContext,
  StyleContract,
  StyleProfile,
  StyleSanitizedGenerationProfile,
} from "@novelfoundry/shared/types/styleEngine";
import { buildFullStyleContractText } from "./styleContractText";

type StyleProfileLike = Partial<StyleProfile> & {
  name?: string | null;
  summary?: string | null;
};

type StyleContextWithSanitizedProfile = {
  sanitizedGenerationProfile?: StyleSanitizedGenerationProfile | null;
};

type StyleGenerationContext = StyleContextWithSanitizedProfile & {
  compiledBlocks?: { contract: StyleContract } | null;
  matchedBindings?: Array<{ styleProfile?: StyleProfileLike | null }>;
};

const ENTITY_SUFFIXES = [
  "世子",
  "殿下",
  "王妃",
  "王爷",
  "太子",
  "公主",
  "皇帝",
  "帝君",
  "剑神",
  "刀神",
  "剑仙",
  "宗主",
  "掌门",
  "城主",
  "将军",
  "军师",
  "国师",
  "侯爷",
  "王朝",
  "王府",
  "皇宫",
  "神殿",
  "圣地",
  "书院",
  "宗门",
  "门阀",
  "帮主",
  "盟主",
  "府邸",
  "王城",
  "郡城",
  "山庄",
  "镖局",
  "楼阁",
  "阁主",
  "寨主",
  "营地",
  "军营",
];
const ENTITY_SUFFIX_PATTERN = new RegExp(
  `[\\u4e00-\\u9fa5]{1,16}(?:${ENTITY_SUFFIXES.join("|")})`,
  "g",
);
const ENTITY_SUFFIX_CAPTURE_PATTERN = new RegExp(`^([\\u4e00-\\u9fa5]+?)(${ENTITY_SUFFIXES.join("|")})$`);
const ENTITY_SUFFIX_END_PATTERN = new RegExp(`(?:${ENTITY_SUFFIXES.join("|")})$`);
const BOOK_TITLE_PATTERN = /《([^》]{2,30})》/g;
const MAX_FORBIDDEN_ENTITY_COUNT = 60;
const MAX_GUIDANCE_LINES = 80;
const MAX_GUIDANCE_LINE_LENGTH = 220;

const GENERIC_ENTITY_PREFIX_EXACT = new Set([
  "这", "那", "该", "某", "本", "此", "其", "每", "各", "众", "诸",
  "一", "两", "三", "几", "多", "少", "老", "小", "大", "新", "旧",
  "前", "后", "正", "副", "假", "真", "敌", "我", "你", "他", "她", "它",
  "位", "个", "名", "座", "间", "处", "家", "所", "的", "之",
  "一位", "那位", "这位", "某位", "各位", "诸位",
  "一个", "那个", "这个", "某个", "每个", "各个",
  "一座", "那座", "这座", "某座", "整座",
  "一处", "那处", "这处", "某处",
  "一名", "那名", "这名", "某名",
  "一群", "一堆", "一些", "不少", "许多", "诸多",
  "所有", "任何", "整个", "所谓", "普通", "一般", "寻常",
  "年轻", "年迈", "神秘", "陌生", "敌军", "我军", "敌方", "己方",
  "历代", "当朝", "本朝", "先任", "现任", "前任", "新任",
]);

const GENERIC_LEADING_CLAUSE_PATTERN = /^(?:这|那|该|某|每|各|此|其|一|两|三|几|多|少|位|个|名|座|处|的|之|进|入|出|回|去|来|看|见|找|问|说|听|被|把|将|向|从|在|到|于|对|给|让|与|和|同|是|有|无|非|不|未|已|仍|再|又|还|只|都|全|很|最|更|太|极|颇|离开|走进|走出|回到|来到|前往|逃离|镇守|守护|掌管|统治|成为|当作|称为|扮演)/;
const GENERIC_TRAILING_MODIFIER_PATTERN = /(?:这|那|该|某|每|各|此|其|一|两|三|几|位|个|名|座|处|的|之|着|了|过|在|到|向|从|与|和|同|是|有|无|非|不|未|已|仍|再|又|还|大|小|老|新|旧|敌|我|他|她|你|本朝|当朝|历代)$/;

const GENERIC_ENTITY_STOPWORDS = new Set([
  "主角",
  "配角",
  "反派",
  "读者",
  "作者",
  "人物",
  "角色",
  "章节",
  "故事",
  "剧情",
  "正文",
  "小说",
  "世界",
  "系统",
  "写法",
  "风格",
  "文本",
  "作品",
  "情节",
  "信息",
  "场景",
  "对话",
]);

function compactText(value: unknown, limit = 4000): string {
  if (typeof value !== "string") {
    return "";
  }
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > limit ? normalized.slice(0, limit) : normalized;
}

function normalizeEntity(value: string): string {
  return value
    .replace(/["'“”‘’\s,，。；;：:《》【】（）()]/g, "")
    .trim();
}

function isGenericTitlePhrase(value: string): boolean {
  const matched = ENTITY_SUFFIX_CAPTURE_PATTERN.exec(value);
  if (!matched) {
    return false;
  }
  const prefix = matched[1] ?? "";
  if (!prefix || GENERIC_ENTITY_PREFIX_EXACT.has(prefix)) {
    return true;
  }
  if (GENERIC_TRAILING_MODIFIER_PATTERN.test(prefix)) {
    return true;
  }
  if (prefix.length <= 4 && GENERIC_LEADING_CLAUSE_PATTERN.test(prefix)) {
    return true;
  }
  return false;
}

function isAllowedEntity(value: string): boolean {
  if (value.length < 2 || value.length > 24) {
    return false;
  }
  if (GENERIC_ENTITY_STOPWORDS.has(value)) {
    return false;
  }
  if (isGenericTitlePhrase(value)) {
    return false;
  }
  if (/^\d+$/.test(value)) {
    return false;
  }
  return /[\u4e00-\u9fa5]/.test(value);
}

function collectProfileText(profile: StyleProfileLike | undefined): string {
  if (!profile) {
    return "";
  }
  const featureText = (profile.extractedFeatures ?? [])
    .flatMap((feature) => [
      feature.label,
      feature.description,
      feature.evidence,
    ])
    .join("\n");
  return [
    profile.name,
    profile.description,
    profile.summary,
    profile.sourceContent,
    profile.analysisMarkdown,
    featureText,
  ].map((item) => compactText(item)).filter(Boolean).join("\n");
}

function extractEntityCandidates(text: string): string[] {
  const entities = new Set<string>();
  const addEntity = (value: string) => {
    const entity = normalizeEntity(value);
    if (isAllowedEntity(entity)) {
      entities.add(entity);
    }
  };
  for (const match of text.matchAll(BOOK_TITLE_PATTERN)) {
    addEntity(match[1] ?? "");
  }
  for (const match of text.matchAll(ENTITY_SUFFIX_PATTERN)) {
    const entity = normalizeEntity(match[0] ?? "");
    addEntity(entity);
    for (let length = 4; length < entity.length && length <= 12; length += 1) {
      const tail = entity.slice(-length);
      if (ENTITY_SUFFIX_END_PATTERN.test(tail)) {
        addEntity(tail);
      }
    }
  }
  return Array.from(entities)
    .sort((left, right) => right.length - left.length || left.localeCompare(right, "zh-Hans-CN"))
    .slice(0, MAX_FORBIDDEN_ENTITY_COUNT);
}

function redactForbiddenEntities(text: string, forbiddenEntities: string[]): string {
  return forbiddenEntities.reduce((current, entity) => {
    if (!entity) {
      return current;
    }
    return current.split(entity).join("[source-entity]");
  }, text);
}

function splitGuidanceLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((line) => (line.length > MAX_GUIDANCE_LINE_LENGTH ? `${line.slice(0, MAX_GUIDANCE_LINE_LENGTH)}...` : line))
    .slice(0, MAX_GUIDANCE_LINES);
}

export function sanitizeStyleContractForGeneration(
  contract: StyleContract | null | undefined,
  sourceProfiles: StyleProfileLike[] = [],
  now: Date = new Date(),
): StyleSanitizedGenerationProfile {
  const sourceProfileNames = Array.from(new Set(
    sourceProfiles
      .map((profile) => profile.name?.trim())
      .filter((name): name is string => Boolean(name)),
  ));
  const contractText = buildFullStyleContractText(contract);
  const sourceText = [
    contractText,
    ...sourceProfiles.map(collectProfileText),
  ].filter(Boolean).join("\n");
  const forbiddenEntities = extractEntityCandidates(sourceText);
  const sanitizedContractText = redactForbiddenEntities(contractText, [...forbiddenEntities, ...sourceProfileNames]);
  const writingGuidance = splitGuidanceLines(sanitizedContractText);
  return {
    writingGuidance,
    forbiddenEntities,
    sourceProfileNames,
    sanitizedAt: now.toISOString(),
    strategy: "deterministic",
  };
}

export function sanitizeStyleContextForGeneration(
  context: ResolvedStyleContext,
  now: Date = new Date(),
): ResolvedStyleContext {
  const sanitizedGenerationProfile = context.sanitizedGenerationProfile ?? sanitizeStyleContractForGeneration(
    context.compiledBlocks?.contract,
    (context.matchedBindings ?? []).flatMap((binding) => binding.styleProfile ? [binding.styleProfile] : []),
    now,
  );
  // Strip raw sourceContent from matched style profiles before returning any runtime bundle
  // while preserving compiledBlocks for downstream post-generation style review.
  const strippedBindings = (context.matchedBindings ?? []).map((binding) => {
    if (!binding.styleProfile || !("sourceContent" in binding.styleProfile)) {
      return binding;
    }
    return {
      ...binding,
      styleProfile: {
        ...binding.styleProfile,
        sourceContent: null,
      },
    };
  });
  return {
    ...context,
    matchedBindings: strippedBindings,
    sanitizedGenerationProfile,
  };
}

export function resolveStyleGenerationProfile(
  context: StyleGenerationContext | null | undefined,
): StyleSanitizedGenerationProfile | undefined {
  if (!context) {
    return undefined;
  }
  return context.sanitizedGenerationProfile ?? sanitizeStyleContractForGeneration(
    context.compiledBlocks?.contract,
    (context.matchedBindings ?? []).flatMap((binding) => binding.styleProfile ? [binding.styleProfile] : []),
  );
}

export function redactStyleSourceReferences(
  text: string,
  generationProfile: StyleSanitizedGenerationProfile | null | undefined,
): string {
  if (!generationProfile) {
    return text;
  }
  return redactForbiddenEntities(text, [
    ...generationProfile.forbiddenEntities,
    ...generationProfile.sourceProfileNames,
  ]);
}

export function detectForbiddenStyleEntities(
  content: string,
  styleContext: StyleContextWithSanitizedProfile | null | undefined,
): string[] {
  const forbiddenEntities = styleContext?.sanitizedGenerationProfile?.forbiddenEntities ?? [];
  if (!content.trim() || forbiddenEntities.length === 0) {
    return [];
  }
  const leakedEntities = forbiddenEntities.filter((entity) => entity && content.includes(entity));
  return leakedEntities.filter((entity) => (
    !leakedEntities.some((other) => other !== entity && other.includes(entity))
  ));
}
