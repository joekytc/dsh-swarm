import type { Handoff } from './types.js';
import type { RoleDeliveryContext } from './role-contract.js';
export { validateContractReview, validateContractReviewResult, validatePlanReviewResult, } from './review-result-validation.js';
export interface ReviewEvidenceValidationOptions {
    /** Trusted by the caller from Chain.executionContractVersion; never read from handoff metadata. */
    executionContractVersion: 1 | 2;
    context?: RoleDeliveryContext;
    contextUnavailableReason?: string;
}
/**
 * 评审证据机械校验（交付质量链 PT/DT 共用）：
 * PT/DT 完成交接 metadata.review_evidence 必须满足角色所需的证据结构，
 * 缺证据拒绝 pass（评审卡 complete 被拒 / orchestrator 不推进）。
 *
 * - PT（计划评审）：必需 verdict + issues + 计划结构字段（对齐需求/完整性/逻辑交互一致性的产物引用）。
 * - DT（实现评审）：必需 verdict + test(exit 0) + build/typecheck/lint + diff 非空 + git 证据 +
 *   ocr/fallback 结论 + issues 处置；test.runner 必须等于 D 卡声明的 tdd.runner（语言无关化，
 *   由调用方经 dRunner 传入；无声明回落 'vitest'，现网兼容）。
 *
 * @param requireIssueRefs v1 链的 DT 未解决 issue 必须带非空 refs（范围由 tasks.md 生命周期闸核对）。
 * @param dRunner DT 一致性输入通道：D 交卡/返工卡 metadata.tdd.runner（调用方从 DT 卡 parents 解析）；
 *   trim 后非空才作为期望值，否则回落 'vitest'。
 * @returns 缺失清单（空数组 = 证据完整）。
 */
export declare function validateReviewEvidence(role: 'pt' | 'dt', handoff: Handoff | undefined, requireIssueRefs?: boolean, dRunner?: string | null, requireTddUnavailableApproval?: boolean, options?: ReviewEvidenceValidationOptions): string[];
