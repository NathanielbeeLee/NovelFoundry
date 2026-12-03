import { createHash } from "node:crypto";
import type { Character } from "@prisma/client";
import type { CharacterProfileImpactFinding, CharacterProfileImpactPreview } from "@novelfoundry/shared/types/novelCharacter";
import { prisma } from "../../../../db/prisma";
import { AppError } from "../../../../middleware/errorHandler";
import { runStructuredPrompt } from "../../../../prompting/core/promptRunner";
import { profileImpactPrompt, type ProfileImpactPromptInput } from "../../../../prompting/prompts/character/profileImpact.prompts";
import type { CharacterInput } from "../../novelCoreShared";
import { normalizeCharacterProhibitions, parseCharacterProhibitionsJson } from "../../characters/characterHardFacts";
import { inferCharacterImportanceTier } from "../../characters/characterImportance";
import { readImpactPage, stalePreview } from "./impactPage";

interface PreviewRequest {
  expectedCharacterUpdatedAt: string;
  patch: Partial<CharacterInput>;
  cursor?: string;
}

function changedFields(character: Character, input: Partial<CharacterInput>): ProfileImpactPromptInput["changes"] {
  const patch = { ...input };
  if (patch.importanceTier !== undefined || patch.castRole !== undefined) {
    patch.importanceTier = inferCharacterImportanceTier(patch.importanceTier, patch.castRole);
  }
  const changes: ProfileImpactPromptInput["changes"] = [];
  for (const field of (Object.keys(patch) as Array<keyof CharacterInput>).sort()) {
    const value = patch[field];
    if (value === undefined) continue;
    const before = field === "prohibitions" ? parseCharacterProhibitionsJson(character.prohibitionsJson) : character[field] || null;
    const after = field === "prohibitions" ? normalizeCharacterProhibitions(value) : value || null;
    if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ field, before, after });
  }
  return changes;
}

export async function previewCharacterProfileImpact(novelId: string, characterId: string, request: PreviewRequest): Promise<CharacterProfileImpactPreview> {
  const character = await prisma.character.findFirst({ where: { id: characterId, novelId } });
  if (!character) throw new AppError("找不到这个角色。", 404);
  if (character.updatedAt.getTime() !== Date.parse(request.expectedCharacterUpdatedAt)) throw stalePreview();
  const changes = changedFields(character, request.patch);
  const profileRevision = createHash("sha256").update(JSON.stringify([novelId, characterId, character.updatedAt, changes])).digest("hex");
  const result: CharacterProfileImpactPreview = { characterId, profileRevision, scannedChapters: 0, findings: [], nextCursor: null };
  if (!changes.length) {
    if (request.cursor) throw stalePreview();
    return result;
  }
  if (JSON.stringify(changes).length > 24000) throw new AppError("本次资料改动较长，请缩小改动范围后再预览。", 422);
  const names = Array.from(new Set([character.name, request.patch.name].filter((name): name is string => Boolean(name?.trim()))));
  const page = await readImpactPage(novelId, characterId, names, profileRevision, request.cursor);
  result.scannedChapters = page.passages.filter((passage) => passage.from === 0).length;
  const emittedOverlapKeys: string[] = [];
  if (page.passages.length) {
    const passages = page.passages.map((passage, index) => ({
      ref: String(index + 1), chapter: `第${passage.chapter.order}章《${passage.chapter.title}》`, text: passage.text,
    }));
    const { output } = await runStructuredPrompt({
      asset: profileImpactPrompt, promptInput: { name: character.name, changes, passages },
      options: { novelId, temperature: 0.1, stage: "character_profile", entrypoint: "profile_impact_preview" },
    });
    const byRef = new Map(passages.map((item, index) => [item.ref, page.passages[index]]));
    const unique = new Map<string, CharacterProfileImpactFinding>();
    for (const finding of output.findings) {
      const passage = byRef.get(finding.ref);
      const position = passage?.text.indexOf(finding.quote) ?? -1;
      if (!passage || position < 0 || !finding.quote.trim() || passage.text.indexOf(finding.quote, position + 1) >= 0
        || !changes.some((change) => change.field === finding.field)) {
        throw new AppError("AI 提供的引文无法对应到唯一的原文位置，请重新检查。", 422);
      }
      const from = passage.from + position;
      const to = from + finding.quote.length;
      const overlapKey = `${finding.field}:${from}:${to}`;
      if (to <= passage.coveredUntil && passage.emittedKeys.has(overlapKey)) continue;
      if (page.splitChapterId === passage.chapter.id && to > page.overlapStartUnit) {
        emittedOverlapKeys.push(overlapKey);
      }
      unique.set(JSON.stringify([passage.chapter.id, from, to, finding.reason]), {
        chapterId: passage.chapter.id, chapterOrder: passage.chapter.order, chapterTitle: passage.chapter.title,
        chapterUpdatedAt: passage.chapter.updatedAt.toISOString(), from, to, quote: finding.quote, reason: finding.reason,
      });
    }
    result.findings = Array.from(unique.values());
  }
  result.nextCursor = page.buildNextCursor(Array.from(new Set(emittedOverlapKeys)));
  const [current, chapters] = await Promise.all([
    prisma.character.findFirst({ where: { id: characterId, novelId }, select: { updatedAt: true } }),
    prisma.chapter.findMany({ where: { novelId, id: { in: page.inspected.map((item) => item.id) } }, select: { id: true, updatedAt: true } }),
  ]);
  const revisions = new Map(chapters.map((item) => [item.id, item.updatedAt.getTime()]));
  if (current?.updatedAt.getTime() !== character.updatedAt.getTime()
    || page.inspected.some((item) => revisions.get(item.id) !== item.updatedAt.getTime())) throw stalePreview();
  return result;
}
