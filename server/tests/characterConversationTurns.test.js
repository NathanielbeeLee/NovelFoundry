const test = require("node:test");
const assert = require("node:assert/strict");
const { prisma } = require("../dist/db/prisma.js");
const { setPromptRunnerStructuredInvokerForTests } = require("../dist/prompting/core/promptRunner.js");
const { CharacterConversationService } = require("../dist/services/characterConversation/CharacterConversationService.js");
const { characterDialogueService } = require("../dist/services/novel/characterDialogue/CharacterDialogueService.js");

const createdAt = new Date("2026-11-28T00:00:00Z");
const baseSubject = { kind: "base_character", scopeKind: "base_library", id: "template" };

test("read-only interviews send recent messages and return the reply from their own write", async (t) => {
  const service = new CharacterConversationService();
  const messages = Array.from({ length: 18 }, (_, index) => ({
    id: String(index).padStart(2, "0"), role: index % 2 ? "character" : "author", content: `Turn[${index}]`,
    evidenceJson: "[]", uncertainty: null, createdAt,
  }));
  const original = { session: prisma.characterConversationSession, base: prisma.baseCharacter, transaction: prisma.$transaction };
  t.after(() => {
    prisma.characterConversationSession = original.session;
    prisma.baseCharacter = original.base;
    prisma.$transaction = original.transaction;
    setPromptRunnerStructuredInvokerForTests();
  });
  prisma.baseCharacter = { findUnique: async () => ({ id: "template", name: "林墨", role: "主角", tags: "", createdAt, updatedAt: createdAt }) };
  prisma.characterConversationSession = {
    findFirst: async ({ include: { turns } }) => {
      assert.deepEqual(turns.orderBy, [{ createdAt: "desc" }, { id: "desc" }]);
      assert.equal(turns.take, 12);
      return { turns: [...messages].reverse().slice(0, turns.take) };
    },
    findUniqueOrThrow: async () => ({
      subjectId: "template", subjectKind: "base_character", scopeKind: "base_library", createdAt, updatedAt: createdAt,
      turns: [...messages, { ...messages[17], id: "other-request" }],
    }),
  };
  prisma.$transaction = (run) => run({
    characterConversationTurn: {
      createManyAndReturn: async ({ data }) => {
        const stored = data.map((turn) => ({ ...turn, id: `own-${turn.role}`, createdAt }));
        messages.push(...stored);
        return stored;
      },
    },
    characterConversationSession: { update: async () => ({}) },
  });
  let rendered;
  setPromptRunnerStructuredInvokerForTests(async ({ messages }) => {
    rendered = messages.map((message) => message.content).join("\n");
    return { data: { characterReply: "我记得你说的话。", evidence: [], uncertainty: null, influenceDraft: null }, repairUsed: false, repairAttempts: 0 };
  });
  const result = await service.sendTurn(baseSubject, "session", "还记得吗？");
  assert.doesNotMatch(rendered, /Turn\[5\]/);
  assert.match(rendered, /Turn\[6\][\s\S]*Turn\[17\]/);
  assert.equal(result.characterTurn.id, "own-character");
  assert.equal(result.influence, null);
});

test("the universal novel entry returns the mirrored ID of the reply saved by this request", async (t) => {
  const service = new CharacterConversationService();
  const original = prisma.characterConversationSession;
  t.after(() => { prisma.characterConversationSession = original; });
  prisma.characterConversationSession = { findFirst: async () => ({ legacyDialogueSessionId: "dialogue" }) };
  t.mock.method(characterDialogueService, "sendTurn", async () => ({ characterTurn: { id: "mine" } }));
  t.mock.method(service, "mirrorLegacySession", async () => ({
    turns: [{ id: "legacy-mine", role: "character" }, { id: "legacy-other", role: "character" }],
  }));
  const result = await service.sendTurn({ kind: "novel_character", scopeKind: "novel", scopeId: "book", id: "lead" }, "session", "再想想。");
  assert.equal(result.characterTurn.id, "legacy-mine");
});
