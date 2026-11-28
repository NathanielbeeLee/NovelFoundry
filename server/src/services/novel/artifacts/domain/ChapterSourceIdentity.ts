import { createHash } from "node:crypto";

/** Same canonical whitespace identity as artifact checkpoints. */
export function buildContentHash(content: string): string {
  return createHash("sha256").update(String(content ?? "").replace(/\s+/g, " ").trim()).digest("hex").slice(0, 24);
}

/** A matching empty hash proves identity, but cannot supply narrative evidence. */
export function currentChapterSummary<T extends { sourceContentHash?: string | null }>(
  content: string | null | undefined,
  summary: T | null | undefined,
): T | null {
  return content?.trim() && summary?.sourceContentHash === buildContentHash(content) ? summary : null;
}
