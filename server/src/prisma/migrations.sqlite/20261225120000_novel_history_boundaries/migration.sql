ALTER TABLE "Novel" ADD COLUMN "historyRevision" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS "NovelHistoryBoundary" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "novelId" TEXT NOT NULL,
    "boundaryRevision" INTEGER NOT NULL,
    "editedChapterId" TEXT,
    "editedChapterOrder" INTEGER NOT NULL,
    "editReason" TEXT NOT NULL DEFAULT 'prose_edit',
    "saveEventId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'active',
    "cutoffVerdict" TEXT,
    "cutoffReason" TEXT,
    "validatedThroughOrder" INTEGER,
    "beforeEvidenceJson" TEXT,
    "afterEvidenceJson" TEXT,
    "resolvedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "NovelHistoryBoundary_novelId_fkey" FOREIGN KEY ("novelId") REFERENCES "Novel" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "NovelHistoryBoundary_novelId_boundaryRevision_key"
ON "NovelHistoryBoundary"("novelId", "boundaryRevision");

CREATE INDEX IF NOT EXISTS "NovelHistoryBoundary_novelId_status_editedChapterOrder_idx"
ON "NovelHistoryBoundary"("novelId", "status", "editedChapterOrder");

CREATE INDEX IF NOT EXISTS "NovelHistoryBoundary_novelId_editedChapterId_status_idx"
ON "NovelHistoryBoundary"("novelId", "editedChapterId", "status");
