import type { BoardState, Task } from './types.js';
import type { ReviewTarget } from './execution-contract.js';
export type DeliveryReviewTarget = Extract<ReviewTarget, {
    kind: 'delivery';
}>;
export type PlanReviewTarget = Extract<ReviewTarget, {
    kind: 'plan';
}>;
/** Structural validation only; it does not establish that a producer created the code digest. */
export declare function validateDeliveryReviewTargetShape(candidate: unknown): string[];
/** Structural validation only; proposal/adoption provenance belongs to projection and service. */
export declare function validatePlanReviewTargetShape(candidate: unknown): string[];
export declare function validatePlanReviewTarget(candidate: unknown, expected: PlanReviewTarget): string[];
/** Compares an already-derived current binding separately from ReviewResult validation. */
export declare function validateDeliveryReviewTarget(candidate: unknown, expected: DeliveryReviewTarget): string[];
/** 评审目标推导（PT/DT 共用，2026-09-15 由 v-orchestrator 内联逻辑下沉）：
 *  - currentTarget = 该评审卡实际评审的任务（复审卡经 reworkOfTaskId 指向返工卡；首评回退 parents[0] → 阶段源任务）；
 *  - root = 沿 reworkOfTaskId 链到顶（原任务），reviewStatus 落点。
 *  返回 null = 无法推导（调用方按原语义处理，如 gave-up）。
 *  编排层与恢复 service 共用同一份推导，消除双份逻辑漂移。 */
export declare function resolveReviewTarget(state: BoardState, reviewTask: Task, chainId: string): {
    currentTarget: Task;
    root: Task;
} | null;
/** Identifies v2 W3 from parent edges, publication state, or persisted task phase order. */
export type WPublicationPhase = 'w1' | 'w2' | 'w3' | 'unknown';
/**
 * The single W publication phase decision. It uses the persisted task mode and
 * the authoritative parent identities bound when the card was created. History
 * (later D completions or later children) cannot change an existing card's phase.
 */
export declare function wPublicationPhase(state: BoardState, task: Task): WPublicationPhase;
export declare function isV2W3Task(state: BoardState, task: Task): boolean;
/**
 * A W card that has to be audited as a W3 attempt.
 *
 * The phase identity answers what a card is. The audit answers whether a
 * broken W3 is still reported: a card whose parents name a delivery or a
 * review, or that was created after a delivery, is a W3 attempt even when
 * its own parents cannot resolve the phase. Reporting it keeps a missing
 * final D visible instead of silently downgrading the card.
 */
export declare function isV2W3Candidate(state: BoardState, task: Task): boolean;
/**
 * The accepted ReviewResult artifact could not be independently read.
 *
 * This is a real condition, not a placeholder: it is reported only when the
 * caller could not establish that the accepted artifact is readable through a
 * trusted artifact reader.
 */
export declare const W3_ARTIFACT_UNREADABLE_BLOCKER = "W3 publication blocked: the accepted ReviewResult artifact cannot be independently read without the safe T03 artifact store";
/**
 * How a caller established the readability of the accepted ReviewResult artifact.
 *
 * - 'verified': the artifact was independently read and matched its digest.
 * - 'unreadable': the artifact could not be independently read.
 * - 'enforced-by-caller': the caller enforces the condition itself before it
 *   can succeed, so the condition is not an additional blocker here.
 * - 'unknown': no verdict is available, so the condition fails closed.
 */
export type ArtifactReadabilityVerdict = 'verified' | 'unreadable' | 'enforced-by-caller' | 'unknown';
/**
 * Structural W3 publication blockers: every condition that can be decided from
 * persisted state alone.
 *
 * The accepted ReviewResult artifact readability is deliberately not part of
 * this list — it needs a trusted artifact reader, which only some callers
 * have. See contractW3PublicationBlockers.
 */
export declare function contractW3StructuralBlockers(state: BoardState, w3TaskId: string): string[];
/**
 * Returns fail-closed W3 publication findings: the structural blockers plus the
 * accepted ReviewResult artifact readability condition.
 *
 * Callers that can read the artifact pass the verdict they established
 * ('verified' or 'unreadable'); callers that cannot leave it unset, and the
 * condition then fails closed.
 */
export declare function contractW3PublicationBlockers(state: BoardState, w3TaskId: string, artifactReadability?: ArtifactReadabilityVerdict): string[];
