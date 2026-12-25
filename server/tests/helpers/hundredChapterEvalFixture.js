const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { PrismaClient } = require("@prisma/client");
const { PrismaBetterSqlite3 } = require("@prisma/adapter-better-sqlite3");

const ANCHOR_EVIDENCE = {
  3: "第3章：林青在古井底拾得一枚刻有星纹的铜钥匙，贴身藏入袖袋。",
  5: "第5章：为挡断崖落石，林青左手永久留下旧伤，此后无法再持重剑。",
  8: "第8章：林青私下查明镇北侯府幕后主使是谢长风，但刻意瞒着沈明。",
  12: "第12章：青铜门锁上的三道残纹与星纹铜钥匙严丝合缝，伏笔初埋。",
  15: "第15章：雨夜渡口议事，众人定下三日后北上苍梧城的路线。",
  24: "第24章：林青将星纹铜钥匙交由沈明代为保管，以备北上失散。",
  37: "第37章：沈明与林青因寒鸦谷旧案产生猜忌，同盟关系出现裂痕。",
  53: "第53章：密室中出现疑似谢长风手书的残页，待核实其真伪。",
  68: "第68章：沈明当众拆穿伪造密信，纠正此前对林青私通敌营的误解。",
  81: "第81章：失踪数十章的旧部周衡重返苍梧城，带来边关密报。",
  92: "第92章：大殿对质中，谢长风幕后主使的身份终于彻底公之于众。",
  100: "第100章：青铜门开启，尘埃落定，全书大结局收束。",
};

function createHundredChapterSqliteFixture(options = {}) {
  const chapterCount = options.chapterCount ?? 100;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "novelfoundry-eval-100ch-"));
  const file = path.join(dir, "eval100.sqlite");
  const serverCwd = path.join(__dirname, "../..");
  const ddl = execFileSync(
    "pnpm",
    ["exec", "prisma", "migrate", "diff", "--from-empty", "--to-schema", "src/prisma/schema.sqlite.prisma", "--script"],
    { cwd: serverCwd, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
  );
  const sqlite = new Database(file);
  try {
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("synchronous = NORMAL");
    sqlite.exec(ddl);
  } finally {
    sqlite.close();
  }
  const client = new PrismaClient({
    adapter: new PrismaBetterSqlite3({ url: `file:${file}`, timeout: 5000 }),
  });

  async function seed(buildContentHash) {
    const novelId = "novel-eval-100";
    const otherNovelId = "novel-other-book";

    await client.novel.create({
      data: {
        id: novelId,
        title: "百章连续性基准书",
        estimatedChapterCount: chapterCount,
        outline: "全书结局剧透：第100章谢长风伏诛，青铜门开启。",
        structuredOutline: "第92章揭晓谢长风身份；第100章青铜门大结局。",
      },
    });
    await client.novel.create({
      data: {
        id: otherNovelId,
        title: "无关他书",
        estimatedChapterCount: 20,
      },
    });

    await client.character.createMany({
      data: [
        {
          id: "char-linqing",
          novelId,
          name: "林青",
          role: "主角",
          importanceTier: "lead",
          currentState: "第100章大结局后已归隐山林",
          currentGoal: "第100章后守护青铜门秘密",
          secret: "第8章已得知谢长风是幕后主使",
        },
        {
          id: "char-shenming",
          novelId,
          name: "沈明",
          role: "同伴",
          importanceTier: "major",
          currentState: "第100章已与林青冰释前嫌",
          currentGoal: "第100章后重振镇北侯府",
        },
        {
          id: "char-zhouheng",
          novelId,
          name: "周衡",
          role: "旧部",
          importanceTier: "named",
          currentState: "第81章已返回苍梧城",
          currentGoal: "查清边关内鬼",
        },
      ],
    });

    const chapters = [];
    for (let order = 1; order <= chapterCount; order += 1) {
      const anchor = ANCHOR_EVIDENCE[order] ?? `第${order}章：日常行路与局势推进记录。`;
      chapters.push({
        id: `eval-ch-${String(order).padStart(3, "0")}`,
        novelId,
        order,
        title: `第${order}章`,
        content: anchor,
        chapterStatus: "completed",
        generationState: "approved",
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, order, 0)),
      });
    }
    await client.chapter.createMany({ data: chapters });

    // Seed StoryStateSnapshot for all 100 chapters; optionally mark a stale range.
    const staleRange = options.staleSnapshotRange ?? { start: 31, end: 90 };
    for (const ch of chapters) {
      const isStale = ch.order >= staleRange.start && ch.order <= staleRange.end;
      const hash = isStale
        ? buildContentHash(`已被改写的陈旧正文-${ch.order}`)
        : buildContentHash(ch.content);
      // Deliberately make chapter 5 snapshot have a NEWER createdAt than chapter 100 to test narrative-order sorting.
      const createdAt = ch.order === 5
        ? new Date(Date.UTC(2026, 5, 1, 0, 0, 0))
        : new Date(Date.UTC(2026, 0, 1, 1, ch.order, 0));
      await client.storyStateSnapshot.create({
        data: {
          id: `eval-snap-${String(ch.order).padStart(3, "0")}`,
          novelId,
          sourceChapterId: ch.id,
          sourceContentHash: hash,
          summary: `快照摘要-第${ch.order}章`,
          createdAt,
          characterStates: {
            create: [{
              characterId: "char-linqing",
              summary: `第${ch.order}章时点林青状态`,
              currentGoal: `第${ch.order}章时点林青目标`,
            }],
          },
        },
      });
    }

    // Seed unbound enabled knowledge doc from Book B (must NEVER leak into novelId).
    await client.knowledgeDocument.create({
      data: {
        id: "doc-book-b-finale",
        title: "他书结局资料",
        fileName: "book-b-finale.md",
        status: "enabled",
        activeVersionNumber: 1,
      },
    });
    await client.knowledgeDocumentVersion.create({
      data: {
        id: "ver-book-b-1",
        documentId: "doc-book-b-finale",
        versionNumber: 1,
        content: "book-B-finale 铜钥匙 终极剧透内容",
        contentHash: buildContentHash("book-B-finale 铜钥匙 终极剧透内容"),
        charCount: 24,
      },
    });
    await client.knowledgeDocument.update({
      where: { id: "doc-book-b-finale" },
      data: { activeVersionId: "ver-book-b-1" },
    });

    // Seed an explicitly bound knowledge doc for novelId (MUST remain searchable).
    await client.knowledgeDocument.create({
      data: {
        id: "doc-book-a-lore",
        title: "苍梧风物志",
        fileName: "cangwu-lore.md",
        status: "enabled",
        activeVersionNumber: 1,
      },
    });
    await client.knowledgeDocumentVersion.create({
      data: {
        id: "ver-book-a-1",
        documentId: "doc-book-a-lore",
        versionNumber: 1,
        content: "苍梧城星纹铜钥匙的铸造古法记录",
        contentHash: buildContentHash("苍梧城星纹铜钥匙的铸造古法记录"),
        charCount: 16,
      },
    });
    await client.knowledgeDocument.update({
      where: { id: "doc-book-a-lore" },
      data: { activeVersionId: "ver-book-a-1" },
    });
    await client.knowledgeBinding.create({
      data: {
        targetType: "novel",
        targetId: novelId,
        documentId: "doc-book-a-lore",
      },
    });

    return { novelId, otherNovelId, chapters };
  }

  return {
    dir,
    file,
    client,
    seed,
    async cleanup() {
      await client.$disconnect();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

module.exports = {
  ANCHOR_EVIDENCE,
  createHundredChapterSqliteFixture,
};
