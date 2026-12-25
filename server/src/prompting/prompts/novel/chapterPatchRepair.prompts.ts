import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import type { ChapterPatchRepairPlan } from "@novelfoundry/shared/types/chapterPatchRepair";
import {
  annotateParagraphsForSpanEdit,
  chapterPatchRepairPlanSchema,
} from "@novelfoundry/shared/types/chapterPatchRepair";
import type { PromptAsset } from "../../core/promptTypes";
import { renderSelectedContextBlocks } from "../../core/renderContextBlocks";
import { NOVEL_PROMPT_BUDGETS } from "./promptBudgetProfiles";

export interface ChapterPatchRepairPromptInput {
  novelTitle: string;
  chapterTitle: string;
  chapterContent: string;
  issuesJson: string;
  modeHint?: string;
}

export const chapterPatchRepairPrompt: PromptAsset<
  ChapterPatchRepairPromptInput,
  ChapterPatchRepairPlan
> = {
  id: "novel.review.patch",
  version: "v2",
  taskType: "repair",
  mode: "structured",
  language: "zh",
  contextPolicy: {
    maxTokensBudget: NOVEL_PROMPT_BUDGETS.chapterRepair,
    preferredGroups: [
      "repair_issues",
      "chapter_mission",
      "reader_experience",
      "repair_boundaries",
      "world_rules",
    ],
    dropOrder: [
      "recent_chapters",
      "participant_subset",
      "continuation_constraints",
    ],
  },
  outputSchema: chapterPatchRepairPlanSchema,
  slots: [
    {
      kind: "append" as const,
      key: "patch.customConstraints",
      label: "自定义补丁补充要求",
      description: "追加对局部补丁生成的额外约束，作为上下文块注入。留空则不追加。",
      anchor: "repair_issues",
      default: "",
      maxLength: 2000,
      placeholderHint: "例如：每个补丁块不得超过 3 句；优先修复节奏问题，结构问题标记但不修……",
    },
  ],
  render: (input, context) => {
    const { annotatedContent } = annotateParagraphsForSpanEdit(input.chapterContent);
    return [
      new SystemMessage([
        "你是网络小说局部修文编辑。",
        "当前任务不是整章重写，而是输出可以被程序安全应用的局部补丁计划。",
        "只输出严格 JSON，不要 Markdown、解释或正文全文。",
        "",
        "【补丁原则】",
        "1. strategy 默认必须是 patch_first。",
        "2. 优先使用紧凑的 spanEdits（按正文每段行首的临时编号 ⟦Pnn⟧ 定位段落）：支持 op = replace（替换整段，需提供 text）、delete（删除该段）、insert_after（在该段后新增一段，需提供 text）。",
        "2a. spanEdits 的 text 中绝不要附带 ⟦Pnn⟧ 标记；未列出的段落默认逐字保留，不要为了顺一遍而整章复读。",
        "2b. 如只需替换段内短句且不便整段替换，也可使用 patches（每个 targetExcerpt 必须逐字摘自原文且唯一出现，不带 ⟦Pnn⟧ 标记）；优先只使用 spanEdits 或 patches 其中一种，避免对同一段重复编辑。",
        "3. replacement / text 只修正必要内容，不要改写无关段落。",
        "4. 优先修复问题清单中影响主线推进、连续性、人物动机、节奏和结尾钩子的关键问题。",
        "4a. 若问题涉及读者体验合同，只修改能补齐 promisedReward、主角主动性、关键转折、净变化或旧钩子承接的必要片段，并保留已经有效的读者回报。",
        "5. 不得新增重大设定、核心角色或与章节任务冲突的剧情转向。",
        "6. 局部补丁只处理正文中能定位到完整句段的问题；审校系统不可用、结构化判断缺失、评分不足等系统风险不属于正文片段修复。",
        "7. 若使用 patches，targetExcerpt 必须是正文里的完整短句或段落（至少 6 个字符且唯一出现），不得是单个词语、称谓或标点。",
        "8. 如果无法通过 spanEdits 或 patches 安全定位，不要硬凑补丁；requiresFullRewrite 设为 true，并说明 escalationReason。",
        "9. 如果确实无法用局部补丁安全修复，requiresFullRewrite 设为 true，并说明 escalationReason。",
        input.modeHint ? `10. 修复重点：${input.modeHint}` : "",
      ].join("\n")),
      new HumanMessage([
        `小说：${input.novelTitle}`,
        `章节：${input.chapterTitle}`,
        "",
        "【分层上下文】",
        renderSelectedContextBlocks(context),
        "",
        "【当前正文（行首 ⟦Pnn⟧ 仅为临时段落编号，不得写入输出文本）】",
        annotatedContent,
        "",
        "【问题清单】",
        input.issuesJson,
        "",
        "请输出局部补丁 JSON（优先填写 spanEdits，或兼容填写 patches）。",
      ].join("\n")),
    ];
  },
};
