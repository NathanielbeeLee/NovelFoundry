import type {
  Character,
  CharacterProfileImpactFinding,
  CharacterProfileImpactPreview,
} from "@novelfoundry/shared/types/novel";
import type { UpdateNovelCharacterPayload } from "@/api/novel/characters";
import type { CharacterFormState } from "../characterPanel/characterPanel.types";

const PROFILE_FIELD_LABELS: Record<keyof CharacterFormState, string> = {
  name: "角色名称",
  role: "角色定位",
  gender: "性别",
  importanceTier: "重要度",
  personality: "性格补充",
  background: "背景补充",
  development: "成长弧补充",
  appearance: "外貌",
  physique: "体型",
  attireStyle: "服饰风格",
  signatureDetail: "标志细节",
  voiceTexture: "声音质感",
  presenceImpression: "出场印象",
  currentState: "当前状态",
  currentGoal: "当前目标",
};

const FORM_FIELDS = Object.keys(PROFILE_FIELD_LABELS) as Array<keyof CharacterFormState>;

function normalizeFieldValue(value: string | null | undefined): string {
  return (value ?? "").trim();
}

export function buildCharacterProfileImpactPatch(
  character: Character,
  form: CharacterFormState,
): UpdateNovelCharacterPayload {
  const patch: UpdateNovelCharacterPayload = {};
  for (const field of FORM_FIELDS) {
    const before = field === "gender"
      ? (character.gender ?? "unknown")
      : field === "importanceTier"
        ? (character.importanceTier ?? "named")
        : normalizeFieldValue(character[field]);
    const rawAfter = form[field];
    const after = field === "gender" || field === "importanceTier"
      ? rawAfter
      : normalizeFieldValue(rawAfter);

    if (before === after) {
      continue;
    }
    if ((field === "name" || field === "role") && !after) {
      continue;
    }
    (patch as Record<string, string>)[field] = after;
  }
  return patch;
}

export function describeCharacterProfileChangedFields(patch: UpdateNovelCharacterPayload): string[] {
  return FORM_FIELDS
    .filter((field) => Object.prototype.hasOwnProperty.call(patch, field))
    .map((field) => PROFILE_FIELD_LABELS[field]);
}

function findingKey(finding: CharacterProfileImpactFinding): string {
  return `${finding.chapterId}:${finding.from}:${finding.to}:${finding.quote}`;
}

export function mergeCharacterProfileImpactPreview(
  previous: CharacterProfileImpactPreview | null,
  next: CharacterProfileImpactPreview,
): CharacterProfileImpactPreview {
  if (!previous || previous.characterId !== next.characterId || previous.profileRevision !== next.profileRevision) {
    return next;
  }
  const seen = new Set(previous.findings.map(findingKey));
  const mergedFindings = [...previous.findings];
  for (const item of next.findings) {
    const key = findingKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      mergedFindings.push(item);
    }
  }
  return {
    characterId: next.characterId,
    profileRevision: next.profileRevision,
    scannedChapters: previous.scannedChapters + next.scannedChapters,
    findings: mergedFindings,
    nextCursor: next.nextCursor,
  };
}
