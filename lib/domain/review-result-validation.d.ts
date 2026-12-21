import type { ContractReviewResult, OperationResult, PlanReviewResult, ReviewResult } from './execution-contract.js';
import type { ReviewIssue } from './types.js';
import type { DeliveryReviewTarget } from './review-target.js';
import type { PlanReviewTarget } from './review-target.js';
export declare const DT_ACCEPTANCE_VERDICTS: {
    readonly accepted: "pass";
    readonly 'accepted-with-approved-gaps': "pass";
    readonly rejected: "fail";
    readonly 'needs-evidence': null;
    readonly 'method-revision-required': null;
};
/**
 * The unresolved blocking issues that justify a method-revision request.
 *
 * A method revision changes the approved verification method, so only a
 * blocking critical or high issue with a stated basis and problem can ask
 * for it. A medium or low evidence gap is a supplement or a rework problem
 * and must not open the human revision gate.
 */
export declare function methodRevisionBlockingIssues(review: unknown): readonly ReviewIssue[];
/** Validates the canonical v2 plan result against a proposed or active plan target. */
export declare function validatePlanReviewResult(candidate: unknown, expectedTarget: PlanReviewTarget): OperationResult<PlanReviewResult>;
/** Validates either canonical review target branch without coercing plan output into delivery acceptance. */
export declare function validateContractReview(candidate: unknown, expectedTarget: ContractReviewResult['target']): OperationResult<ContractReviewResult>;
/** Validates the canonical v2 ReviewResult shape, conclusion, and trusted current target. */
export declare function validateContractReviewResult(candidate: unknown, expectedTarget: DeliveryReviewTarget): OperationResult<ReviewResult>;
