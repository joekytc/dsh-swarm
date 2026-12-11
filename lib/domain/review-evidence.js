import { validateV2RoleDelivery } from './role-contract.js';
export { validateContractReview, validateContractReviewResult, validatePlanReviewResult, } from './review-result-validation.js';
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * 评审证据机械校验（V2 交付质量链 PT/DT 共用）：
 * PT/DT 完成交接 metadata.review_evidence 必须是规范 ReviewResult，且与当前被评审目标
 * （已批准 policy + 已采纳 plan + 当前 code digest）逐字段对齐；缺证据即拒绝 pass。
 *
 * 校验分两层：本函数核对 review_evidence 外壳与目标绑定，role-contract 的
 * validateV2RoleDelivery 核对角色交付字段（verdict/acceptance、evidenceRefs、gaps、issues）。
 *
 * @returns 缺失清单（空数组 = 证据完整）。
 */
export function validateReviewEvidence(role, handoff, options) {
    if (!options?.context) {
        return [options?.contextUnavailableReason ?? '[contract-v2] current review context unavailable'];
    }
    if (options.context.phase !== role)
        return ['[contract-v2] review context phase does not match role'];
    if (!handoff)
        return ['[contract-v2] handoff missing'];
    const metadata = handoff.metadata;
    if (!isRecord(metadata))
        return ['[contract-v2] handoff metadata must be an object'];
    const rawEvidence = metadata['review_evidence'];
    if (!isRecord(rawEvidence))
        return ['[contract-v2] review_evidence missing'];
    if (!Object.prototype.hasOwnProperty.call(rawEvidence, 'target'))
        return ['[contract-v2] review_evidence.target required'];
    return validateV2RoleDelivery(role, metadata, options.context);
}
