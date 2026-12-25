import { prisma } from "../../../../db/prisma";

/**
 * Stateless per-assembly novel context loader.
 *
 * Reads the novel's book-level context directly from the database once per
 * chapter context assembly instead of keeping a cross-request in-memory TTL
 * cache that can serve stale character/outline mutations.
 */
export async function fetchNovelContextRow(novelId: string) {
  return prisma.novel.findUnique({
    where: { id: novelId },
    include: {
      world: true,
      genre: {
        select: { name: true, description: true, template: true },
      },
      characters: true,
      bookContract: true,
      storyMacroPlan: true,
      volumePlans: {
        orderBy: { sortOrder: "asc" },
        include: {
          sourceVersion: {
            select: { contentJson: true },
          },
          chapters: {
            orderBy: { chapterOrder: "asc" },
            select: { chapterOrder: true },
          },
        },
      },
      primaryStoryMode: {
        select: {
          id: true,
          name: true,
          description: true,
          template: true,
          parentId: true,
          profileJson: true,
          createdAt: true,
          updatedAt: true,
        },
      },
      secondaryStoryMode: {
        select: {
          id: true,
          name: true,
          description: true,
          template: true,
          parentId: true,
          profileJson: true,
          createdAt: true,
          updatedAt: true,
        },
      },
    },
  });
}

export type NovelContextRow = NonNullable<Awaited<ReturnType<typeof fetchNovelContextRow>>>;
