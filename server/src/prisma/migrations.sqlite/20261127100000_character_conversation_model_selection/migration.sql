-- Applied once by Prisma's migration ledger (SQLite has no ADD COLUMN IF NOT EXISTS).
ALTER TABLE "CharacterConversationSession" ADD COLUMN "modelProvider" TEXT;
ALTER TABLE "CharacterConversationSession" ADD COLUMN "model" TEXT;
ALTER TABLE "CharacterDialogueSession" ADD COLUMN "modelProvider" TEXT;
ALTER TABLE "CharacterDialogueSession" ADD COLUMN "model" TEXT;
