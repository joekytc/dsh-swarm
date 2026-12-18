import type { BoardState, Chain, Handoff, Role, TaskMode } from './types.js';
import type { ArtifactRef, OperationResult, PendingPublicationRecord, PublicationRecord, RepoBinding, ReviewResult, VerificationItem } from './execution-contract.js';
import type { RoleContractView } from './role-contract.js';
export interface DeliveryContext {
    phase: RoleContractView['role'];
    items: readonly VerificationItem[];
    featurePushRequired: boolean;
    /** Affirmative binding derived from trusted chain protocol/recovery state; never read from a delivery payload. */
    fallbackEvidenceRequired?: true;
    /** Approved additional repositories from the active policy; dispatcher supplies canonical strings. */
    additionalRepos?: readonly RepoBinding[];
    /** Canonical D runtime worktrees in policy order; null means no matching anchor. */
    deliveryWorktrees?: {
        primary: string | null;
        additional: readonly (string | null)[];
    };
    /** Persisted handoff entries of the resolved D target, never supplied by DT. */
    currentAdditionalDeliveries?: readonly unknown[];
    /** Injected dispatcher path canonicalizer; the domain layer never imports node:* or calls realpath. */
    canonicalizeRepoDir?: (input: string) => string;
}
export interface DelegationPackage {
    id: string;
    itemIds: readonly string[];
    dependsOn: readonly string[];
    basisRefs: readonly string[];
}
export interface DelegationAttemptEvent {
    sequence: number;
    attemptId: string;
    packageId: string;
    status: 'unsupported-effort' | 'started' | 'completed' | 'failed' | 'stopped';
    childTaskId: string | null;
    effort: string | null;
    evidenceRefs: readonly string[];
    partialChangeRefs: readonly string[];
    selfCheckRefs: readonly string[];
}
export interface DelegationRecovery {
    status: 'not-required' | 'recovered' | 'exhausted';
    basisRefs: readonly string[];
    evidenceRefs: readonly string[];
    supportedEffort: string | null;
}
export interface DelegationTakeover {
    status: 'not-taken-over' | 'taken-over';
    packageIds: readonly string[];
    evidenceRefs: readonly string[];
    preservedChangeRefs: readonly string[];
}
export interface DelegationContract {
    packages: readonly DelegationPackage[];
    attempts: readonly DelegationAttemptEvent[];
    recovery: DelegationRecovery;
    takeover: DelegationTakeover;
}
export interface ReviewModeEvidence {
    actual: 'managed' | 'delegate' | 'direct';
    engineStatus: 'completed' | 'unavailable';
    evidenceRefs: readonly string[];
}
export type EvidenceRequirement = 'required' | 'optional' | 'not-applicable' | 'system-appended-after-gate';
export interface DeliveryItemCoverage {
    itemId: string;
    method: VerificationItem['method'];
    obligationIds: readonly string[];
    targetIds: readonly string[];
    evidence: {
        redRunRef: EvidenceRequirement;
        greenRunRef: EvidenceRequirement;
        analysisEvidenceRefs: 'required';
        approvedGapId: string | null;
        runRefsAllowed: boolean;
    };
}
export interface ReviewReferenceIndex {
    evidenceRefs: readonly string[];
    approvedGapIds: readonly string[];
    requirementRefs: readonly string[];
}
/** Checks reference membership only; callers must obtain this index from the bound source records. */
export declare function validateReviewReferences(review: Pick<ReviewResult, 'evidenceRefs' | 'gaps' | 'issues'>, available: ReviewReferenceIndex): string[];
export declare function validateReviewReferences(review: unknown, available: unknown): string[];
/** Derives evidence obligations independently; an approved gap never covers another item. */
export declare function deriveDeliveryCoverage(context: DeliveryContext): readonly DeliveryItemCoverage[];
/**
 * Checks ordered delegation events against the current plan item boundaries.
 *
 * A malformed delegation is reported, never accepted: the payload is a model
 * claim about child work, so an unreadable shape must not read as "nothing to
 * check". Every rejected shape names the offending path and the shape it
 * expects, which is also what the role has to correct before resubmitting.
 */
export declare function validateDelegationContract(value: unknown, plannedItems: readonly VerificationItem[]): string[];
/** Ensures a stated review mode and its evidence are part of the current DT result. */
export declare function validateReviewModeEvidence(value: unknown, reviewEvidence: unknown): string[];
export declare function requiredDeliveryKeys(assignee: Role, mode: TaskMode): string[];
/** v2：pt_decision 结构校验（needed 布尔必填；needed=true 时 reason 必填）。返回缺失键列表。
 *  2026-09-21：metadata 非对象（双重编码字符串）时报类型真因，不产生误导性 'pt_decision' 缺键文案。 */
/**
 * 取一条缺失项对应的**字段名**。
 *
 * `missingDeliveryKeys` / `missingChecklistContractKeys` 的返回值可能是
 * 「字段名」也可能是「字段名 + 括号说明」（如 `kb_url (host 前缀必须为 …)`），
 * 历史上调用方把整个字符串当字段名拼进 `metadata.${key}`，产出不存在的字段，
 * 模型照着补永远补不上（2026-11-26 P 卡）。这里只切出真实字段名。
 */
export declare function deliveryFieldName(entry: string): string;
export declare function missingPtDecisionKeys(handoff: Handoff | undefined): string[];
/** 缺失的交付键（存在但为空的字符串/非字符串均视为缺失；pt_decision 走结构校验透传细粒度键）。
 *  可选 kbUrlBase：提供时对 w:kb 的 kb_url 做 host 前缀硬校验（防 LLM 手写错域名）、对 page_path 做
 *  命名空间格式校验（防 LLM 自造路径/拼错层级）——未提供则仅非空校验（兼容旧调用/测试）。 */
export declare function missingDeliveryKeys(assignee: Role, mode: TaskMode, handoff: Handoff | undefined, kbUrlBase?: string): string[];
export declare function missingChecklistContractKeys(chain: Chain, handoff: Handoff | undefined): string[];
export declare function hasRequiredDelivery(assignee: Role, mode: TaskMode, handoff: Handoff | undefined): boolean;
export interface GitDelivery {
    commitHash: string;
    branch: string;
    worktreeDir: string;
    push: {
        required: boolean;
        status: 'not-required' | 'succeeded' | 'failed';
        evidenceRefs: readonly string[];
    };
}
/** Local KB pages never expose a remote URL; remote URLs must use the configured wiki-vault base. */
export declare function publicationKbUrl(kbMode: 'remote' | 'local', configuredBaseUrl: string, pagePath: string): string;
/** Immutable W2/W3 paths include the full content digest so a later version cannot overwrite history. */
export declare function versionedPublicationPagePath(pagePrefix: string, repoSlug: string, chainId: string, taskId: string, contentDigest: string): string;
/** Validates the system projection of a D handoff; push policy is supplied by the active contract. */
export declare function validateGitDelivery(value: unknown, requiredPush: boolean): OperationResult<GitDelivery>;
export type PublicationObservation = {
    state: 'not-checked' | 'read-failed' | 'matching' | 'missing' | 'mismatch' | 'unknown';
    result: ArtifactRef | null;
};
export interface PublicationRecoveryPlan {
    action: 'write' | 'read-original' | 'verified' | 'uncertain';
    checkpoint: PendingPublicationRecord;
    publication: PublicationRecord | null;
}
/** Pure checkpoint transition planner. It does not persist events or perform wiki IO. */
export declare function resolvePublicationCheckpoint(current: PendingPublicationRecord | null, request: Omit<PendingPublicationRecord, 'step' | 'result'>, observation: PublicationObservation): OperationResult<PublicationRecoveryPlan>;
/** 交付契约缺失的父卡项（供 V 建下游卡前的前置校验）。 */
export interface MissingParentDelivery {
    taskId: string;
    assignee: Role;
    mode: TaskMode;
    missing: string[];
}
/** 对一组父任务 id 做交付契约校验，返回缺关键交付物的父卡清单（无缺失返回空数组）。
 *  kbUrlBase 可选透传 missingDeliveryKeys（与上方 kbUrlBase 推导修正配套——local 模式传 '' 走 strict local 分支）。 */
export declare function missingParentDelivery(state: BoardState, parentIds: string[], kbUrlBase?: string): MissingParentDelivery[];
