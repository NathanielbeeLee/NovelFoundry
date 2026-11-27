ALTER TABLE "CharacterConversationSession" ADD COLUMN IF NOT EXISTS "modelProvider" TEXT;
ALTER TABLE "CharacterConversationSession" ADD COLUMN IF NOT EXISTS "model" TEXT;
ALTER TABLE "CharacterDialogueSession" ADD COLUMN IF NOT EXISTS "modelProvider" TEXT;
ALTER TABLE "CharacterDialogueSession" ADD COLUMN IF NOT EXISTS "model" TEXT;
