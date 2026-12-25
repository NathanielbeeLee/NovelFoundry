import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { z } from "zod";
import type { PromptAsset } from "../../core/promptTypes";

export const historyEarlyCutoffOutputSchema = z.object({
  verdict: z.enum(["equivalent", "changed", "uncertain"]),
  reason: z.string().trim().min(1).max(600),
  impactedDimensions: z.array(
    z.enum([
      "character_state",
      "relation",
      "information_secret",
      "foreshadow_payoff",
      "timeline",
      "world_fact",
    ]),
  ).default([]),
  confidence: z.number().min(0).max(1).optional(),
});

export type HistoryEarlyCutoffOutput = z.infer<typeof historyEarlyCutoffOutputSchema>;

export interface HistoryEarlyCutoffPromptInput {
  novelId: string;
  editedChapterOrder: number;
  editReason: string;
  beforeEvidenceText: string;
  afterEvidenceText: string;
}

const EARLY_CUTOFF_EXAMPLE: HistoryEarlyCutoffOutput = {
  verdict: "equivalent",
  reason: "本次修改仅调整了文字润色和景物描写，角色状态、关系、持有物品、已知秘密、伏笔与时间线事实均未改变。",
  impactedDimensions: [],
  confidence: 0.94,
};

export const historyEarlyCutoffPrompt: PromptAsset<
  HistoryEarlyCutoffPromptInput,
  HistoryEarlyCutoffOutput
> = {
  id: "state.history.early_cutoff",
  version: "v1",
  taskType: "summary",
  mode: "structured",
  language: "zh",
  contextPolicy: {
    maxTokensBudget: 0,
  },
  structuredOutputHint: {
    example: EARLY_CUTOFF_EXAMPLE,
    note: "只允许输出 equivalent、changed、uncertain 三种判定之一；当信息不足或存在歧义时必须保守输出 uncertain。",
  },
  outputSchema: historyEarlyCutoffOutputSchema,
  render: (input) => [
    new SystemMessage([
      "你是长篇中文小说的历史修改下游影响判定器（Early-Cutoff Evaluator）。",
      "你的任务是对比某一历史章节在修改前后的结构化故事证据，判断本次修改是否可能影响后续章节的连续性状态。",
      "",
      "只输出一个合法 JSON 对象，不要输出 Markdown、解释或多余文本。",
      "",
      "三态判定标准：",
      "1. equivalent：修改仅涉及文辞润色、节奏微调或细节措辞，对角色生死/伤势/位置/持有物品/目标、人物关系、谁知道或不知道某个秘密、伏笔埋设或兑现结果、关键时间线事件及硬事实均无实质改变，后续章节状态可直接沿用。",
      "2. changed：修改改变了任意一项会影响后续章节的事实、角色状态、关系立场、物品归属、信息认知边界、秘密揭晓、伏笔走向或关键事件结果。",
      "3. uncertain：修改前后证据不完整、缺少摘要/事实对照，或无法高把握确认是否会影响后续章节；宁可保守判 uncertain 也绝不能误判 equivalent。",
      "",
      "输出要求：reason 使用简明简体中文说明判断依据；impactedDimensions 列出受影响维度（equivalent 时为空数组）。",
    ].join("\n")),
    new HumanMessage([
      `小说ID：${input.novelId}`,
      `修改章节：第${input.editedChapterOrder}章（触发来源：${input.editReason}）`,
      "",
      "【修改前历史基线证据】",
      input.beforeEvidenceText,
      "",
      "【修改后最新证据】",
      input.afterEvidenceText,
    ].join("\n")),
  ],
};
