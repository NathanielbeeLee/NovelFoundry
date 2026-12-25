import type { OriginalReferenceBrief, ReferenceMechanisms, ReferenceSourceSnapshot } from "../domain/referenceStartContract";
import {
  normalizeReferenceCraftBlueprint,
  validateReferenceCraftIsolation,
} from "../domain/referenceCraftGuard";

export interface ReferencePipelinePorts {
  abstract(source: ReferenceSourceSnapshot, retry: boolean): Promise<ReferenceMechanisms>;
  generate(abstract: ReferenceMechanisms): Promise<OriginalReferenceBrief>;
  review(source: ReferenceSourceSnapshot, abstract: ReferenceMechanisms, brief: OriginalReferenceBrief): Promise<boolean>;
  stage(stage: "extracting" | "generating" | "reviewing"): Promise<void>;
}

/**
 * 3-layer anti-plagiarism reference pipeline:
 * Layer 1: Generator port receives ONLY sanitized abstract mechanisms + craft blueprint (never source sections/IDs).
 * Layer 2: Deterministic proper-noun & contiguous text-overlap guard rejects leakage before semantic review.
 * Layer 3: Semantic originality review verifies independent characters, world, and plot.
 */
export async function generateIsolatedReferenceBrief(source: ReferenceSourceSnapshot, ports: ReferencePipelinePorts) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await ports.stage("extracting");
    const rawAbstract = await ports.abstract(source, attempt > 0);
    const normalizedBlueprint = rawAbstract.craftBlueprint
      ? normalizeReferenceCraftBlueprint(rawAbstract.craftBlueprint, source.coverage)
      : undefined;
    const abstract: ReferenceMechanisms = normalizedBlueprint
      ? { ...rawAbstract, craftBlueprint: normalizedBlueprint }
      : rawAbstract;

    await ports.stage("generating");
    const brief = await ports.generate(abstract);

    await ports.stage("reviewing");
    const layer2 = validateReferenceCraftIsolation(source, abstract, brief);
    if (!layer2.passed) {
      continue;
    }
    if (await ports.review(source, abstract, brief)) {
      return {
        abstract,
        brief,
        craftBlueprint: normalizeReferenceCraftBlueprint(abstract.craftBlueprint, source.coverage),
      };
    }
  }
  throw new Error("原创方向仍与参考作品过于接近，请调整创作要求后重试。");
}
