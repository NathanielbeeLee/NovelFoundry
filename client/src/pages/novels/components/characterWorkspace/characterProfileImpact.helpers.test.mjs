import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCharacterProfileImpactPatch,
  describeCharacterProfileChangedFields,
  mergeCharacterProfileImpactPreview,
} from "./characterProfileImpact.helpers.ts";

const BASE_CHARACTER = {
  id: "char-1",
  novelId: "novel-1",
  name: "林澈",
  role: "主角",
  gender: "male",
  importanceTier: "lead",
  personality: "冷静谨慎",
  background: "北境遗孤",
  development: "",
  appearance: "黑发冷眸",
  physique: "",
  attireStyle: "",
  signatureDetail: "",
  voiceTexture: "",
  presenceImpression: "",
  currentState: "潜伏调查",
  currentGoal: "查清旧案",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-03T10:00:00.000Z",
};

const BASE_FORM = {
  name: "林澈",
  role: "主角",
  gender: "male",
  importanceTier: "lead",
  personality: "冷静谨慎",
  background: "北境遗孤",
  development: "",
  appearance: "黑发冷眸",
  physique: "",
  attireStyle: "",
  signatureDetail: "",
  voiceTexture: "",
  presenceImpression: "",
  currentState: "潜伏调查",
  currentGoal: "查清旧案",
};

test("buildCharacterProfileImpactPatch returns empty object when form matches saved character", () => {
  const patch = buildCharacterProfileImpactPatch(BASE_CHARACTER, BASE_FORM);
  assert.deepEqual(patch, {});
  assert.deepEqual(describeCharacterProfileChangedFields(patch), []);
});

test("buildCharacterProfileImpactPatch captures only changed fields and ignores blank required name/role", () => {
  const patch = buildCharacterProfileImpactPatch(BASE_CHARACTER, {
    ...BASE_FORM,
    name: "   ",
    gender: "female",
    appearance: "白发红瞳",
    currentState: "  潜伏调查 ",
  });
  assert.deepEqual(patch, {
    gender: "female",
    appearance: "白发红瞳",
  });
  assert.deepEqual(describeCharacterProfileChangedFields(patch), ["性别", "外貌"]);
});

test("mergeCharacterProfileImpactPreview accumulates scanned chapters and deduplicates overlap findings", () => {
  const page1 = {
    characterId: "char-1",
    profileRevision: "rev-1",
    scannedChapters: 2,
    findings: [
      {
        chapterId: "ch-1",
        chapterOrder: 1,
        chapterTitle: "雨夜",
        chapterUpdatedAt: "2026-12-03T10:00:00.000Z",
        from: 10,
        to: 20,
        quote: "他黑发垂落",
        reason: "发色变化",
      },
    ],
    nextCursor: "cursor-2",
  };
  const page2 = {
    characterId: "char-1",
    profileRevision: "rev-1",
    scannedChapters: 1,
    findings: [
      page1.findings[0],
      {
        chapterId: "ch-2",
        chapterOrder: 2,
        chapterTitle: "破晓",
        chapterUpdatedAt: "2026-12-03T10:00:00.000Z",
        from: 4,
        to: 14,
        quote: "少年黑发凌乱",
        reason: "发色与性别称谓冲突",
      },
    ],
    nextCursor: null,
  };
  const merged = mergeCharacterProfileImpactPreview(page1, page2);
  assert.equal(merged.scannedChapters, 3);
  assert.equal(merged.findings.length, 2);
  assert.equal(merged.nextCursor, null);
});
