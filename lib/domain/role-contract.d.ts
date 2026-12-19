import type { DeliveryContext, DeliveryItemCoverage } from './delivery-contract.js';
import { greenSelectionIssue } from './contract-policy.js';
import { type PublicationRecord, type Ref } from './execution-contract.js';
import type { KanbanEvent } from './types.js';
export { DT_ACCEPTANCE_VERDICTS } from './review-result-validation.js';
export type RoleContractRole = 'p' | 'pt' | 'w2' | 'd' | 'dt' | 'w3' | 'v';
export interface ContentEntry {
    id: string;
    text: string;
    sourceRefs: readonly string[];
    producer: 'system' | 'agent' | 'user';
    status: 'current' | 'historical' | 'unknown';
}
/**
 * One completion rejection as the rejected role reads it.
 *
 * A rejection used to exist only as an event, so the role had to re-derive the
 * rule and the way out from its own transcript. The projection carries both,
 * because a bare refusal is what sends a model looking for a way around the
 * gate instead of correcting the delivery.
 */
export interface RecentRejection {
    historical?: boolean;
    code: string;
    fields: readonly string[];
    /** The rule that rejected the delivery. */
    rule: string;
    /** What to do about it on the same task. Never empty. */
    nextAction: string;
    attempt: number;
}
export interface RoleContractView {
    role: RoleContractRole;
    scenario: 'initial' | 'rework' | 'resume';
    chainId: string;
    taskId: string | null;
    contractVersion: 'v1' | 'v2' | 'unknown';
    task: readonly ContentEntry[];
    basis: readonly ContentEntry[];
    delivery: readonly ContentEntry[];
    upstream: readonly ContentEntry[];
    references: readonly string[];
    issues: readonly RoleContractIssue[];
    bindings: readonly RoleContractBinding[];
    errorRoutes: readonly RoleContractErrorRoute[];
    recovery: RoleContractRecovery | null;
    revisions: RoleContractRevisions;
    deliveryContext: RoleDeliveryContext;
    /** Newest-first rejections of this same task, at most three. */
    recentRejections: readonly RecentRejection[];
}
export interface RoleContractIssue {
    ref: string;
    status: 'open' | 'resolved' | 'unknown';
    /** The issue headline. Without it the rework card cannot name the defect. */
    title?: string;
    /** Where the defect lives, so a rework card can act on it. */
    location?: string;
    text?: string;
    criterion?: string;
    suggestion?: string;
    sourceRefs?: readonly string[];
}
export interface RoleContractBinding {
    name: string;
    status: 'bound' | 'unknown' | 'missing';
    value?: string;
}
/** Machine-checkable facts about a blocked-condition route.
 * `action` was removed: a free-form tool-call imperative in the role prompt
 * let the model write `task/blocked` itself. State writes belong to the
 * server-side FailureFact gate; the prompt states facts only. `machineCheck`
 * is a server-side decision identifier, not prose for the model. */
export interface RoleContractErrorRoute {
    condition: string;
    reasonCode: string;
    owner: 'system' | 'human-decision' | 'human-env' | 'agent';
    machineCheck: string;
    nextAction: string;
}
export interface RoleContractRecovery {
    status: string;
    checkpoint: string | null;
    nextAction: string;
    userComment: string | null;
    /**
     * The human continuation note of the recovery request, if the user wrote
     * one.
     *
     * It is a **note**, not an authorization and not a stop reason: it is kept
     * separate from the system stop reason, the recovery checkpoint and the
     * approved contract, and it never replaces any of them. An empty note is
     * the normal case — a continuation may carry no note at all.
     */
    continuationNote?: string | null;
    submissionAfterResume?: 'observed' | 'not-observed';
    /** Persisted system stop fact for a runtime continuation; separate from the human note. */
    runtimeInterruption?: {
        id: string;
        code: string;
        category: string;
        detail: string;
    } | null;
    /** Why the task was blocked. This is the block reason, not the unblock
     *  decision — the two are separate persisted facts. */
    blockReason?: string | null;
    /** The human unblock decision that released the task. */
    unblockReason?: string | null;
    /** What the human asked recovery to do; separate from the audit note. */
    disposition?: 'continue' | 'external-fixed' | 'redirect' | 'abandon' | null;
    /** Persisted diagnosis from the last block. Missing means unknown, not healthy. */
    blockDiagnosis?: {
        category: string;
        owner: string;
        blockCount: number;
        unblockCount: number;
        failedChecks: readonly string[];
    } | null;
    sourceRefs: readonly string[];
    currentIssueRefs: readonly string[];
}
export interface RoleContractRevisions {
    active: readonly ContentEntry[];
    pending: readonly ContentEntry[];
}
export type RoleContractKernel = 'p' | 'pt' | 'w' | 'd' | 'dt' | 'v';
/** W2 and W3 share one stable kernel; phase-specific instructions remain explicit. */
export declare function roleKernelForContractRole(role: RoleContractRole): RoleContractKernel;
export interface RoleDeliverySchema {
    type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';
    description?: string;
    properties?: Readonly<Record<string, RoleDeliverySchema>>;
    required?: readonly string[];
    additionalProperties?: false;
    items?: RoleDeliverySchema;
    oneOf?: readonly RoleDeliverySchema[];
    anyOf?: readonly RoleDeliverySchema[];
    allOf?: readonly RoleDeliverySchema[];
    not?: RoleDeliverySchema;
    enum?: readonly (string | number | boolean | null)[];
    const?: string | number | boolean | null;
    pattern?: string;
    minLength?: number;
    minItems?: number;
    maxItems?: number;
}
export type DeliverySchemaValue<S extends RoleDeliverySchema> = S extends {
    const: infer Value;
} ? Value : S extends {
    enum: readonly (infer Value)[];
} ? Value : S extends {
    type: 'object';
    properties: infer Properties extends Readonly<Record<string, RoleDeliverySchema>>;
    required: infer Required;
} ? Required extends readonly (keyof Properties)[] ? Required extends readonly (infer Key extends keyof Properties)[] ? {
    -readonly [Property in Key]-?: DeliverySchemaValue<Properties[Property]>;
} & {
    -readonly [Property in Exclude<keyof Properties, Key>]?: DeliverySchemaValue<Properties[Property]>;
} : never : never : S extends {
    type: 'array';
    items: infer Item extends RoleDeliverySchema;
} ? DeliverySchemaValue<Item>[] : S extends {
    type: 'string';
} ? string : S extends {
    type: 'number' | 'integer';
} ? number : S extends {
    type: 'boolean';
} ? boolean : S extends {
    type: 'null';
} ? null : S extends {
    anyOf: readonly (infer Variant extends RoleDeliverySchema)[];
} ? DeliverySchemaValue<Variant> : S extends {
    oneOf: readonly (infer Variant extends RoleDeliverySchema)[];
} ? DeliverySchemaValue<Variant> : unknown;
export interface RoleDeliveryCurrentTarget {
    taskId: string;
    policyRef: Ref;
    planRef: Ref;
    codeDigest: string | null;
}
export interface RoleDeliveryContext extends DeliveryContext {
    selectionIssue?: ReturnType<typeof greenSelectionIssue>;
    currentTarget?: RoleDeliveryCurrentTarget;
    roleBindings?: readonly RoleContractBinding[];
    /** Trusted current policy/gaps exposed to descriptor rules; never inferred from the delivery. */
    currentPolicy?: {
        ref: Ref;
        approvedGapIds: readonly string[];
    };
    packageAssessmentCheck?: {
        count: number | null;
        basis: string | null;
        sourceRefs: readonly string[];
    };
}
export type V2ReceivingRole = 'p' | 'd' | 'pt' | 'dt';
/**
 * PT deliveries can name the reviewed plan in one of three receiver-supported
 * locations. The nested object is authoritative for the KB review page; the
 * top-level string is a v2 compatibility alias retained because accepted v2
 * chains already deliver it. Every consumer reads this one location table.
 */
export declare const PT_REVIEW_ARTIFACT_LOCATIONS: readonly [{
    readonly completeKey: "artifacts_path";
    readonly metadataPath: "handoff.metadata.artifacts_path";
    readonly guidance: "artifacts_path 位于 handoff.metadata 顶层，值为非空字符串。";
    readonly valueSchema: {
        readonly type: "string";
        readonly minLength: 1;
    };
    readonly legacySchema: true;
    readonly v2Schema: true;
}, {
    readonly completeKey: "review_evidence.reviewPage";
    readonly metadataPath: "handoff.metadata.review_evidence.reviewPage";
    readonly guidance: "review_evidence.reviewPage 位于 handoff.metadata.review_evidence 内，形状为 { pagePath, kbUrl }。";
    readonly valueSchema: {
        readonly type: "object";
        readonly properties: {
            readonly pagePath: {
                readonly type: "string";
                readonly minLength: 1;
            };
            readonly kbUrl: {
                readonly type: "string";
                readonly minLength: 1;
            };
        };
        readonly required: readonly ["pagePath", "kbUrl"];
        readonly additionalProperties: false;
    };
    readonly legacySchema: true;
    readonly v2Schema: false;
}, {
    readonly completeKey: "reviewPage";
    readonly metadataPath: "handoff.metadata.reviewPage";
    readonly guidance: "顶层 reviewPage 是兼容别名，权威位置是 review_evidence.reviewPage；兼容值为 handoff.metadata.reviewPage 的非空字符串。";
    readonly valueSchema: {
        readonly type: "string";
        readonly minLength: 1;
    };
    readonly legacySchema: true;
    readonly v2Schema: true;
}];
export type PtReviewArtifactLocation = typeof PT_REVIEW_ARTIFACT_LOCATIONS[number]['completeKey'];
export type PtReviewPageEvidence = DeliverySchemaValue<Extract<(typeof PT_REVIEW_ARTIFACT_LOCATIONS)[number], {
    readonly completeKey: 'review_evidence.reviewPage';
}>['valueSchema']>;
/** Resolve the reviewed plan locator using the receiver's one location table. */
export declare function ptReviewArtifactInMetadata(metadata: unknown): {
    location: PtReviewArtifactLocation;
    value: unknown;
} | null;
export declare const DELIVERY_RULE_IDS: readonly ["plan-coverage", "review-target-current", "git-commit-real", "push-when-required", "method-evidence", "publication-receipt-matches"];
export type DeliveryRuleId = typeof DELIVERY_RULE_IDS[number];
export declare const DELIVERY_RULE_GLOSS: Record<DeliveryRuleId, string>;
export interface DeliveryDescriptor {
    role: RoleContractRole;
    schema: RoleDeliverySchema;
    examples: readonly Readonly<Record<string, unknown>>[];
    ruleIds: readonly DeliveryRuleId[];
    itemCoverage: readonly DeliveryItemCoverage[];
    /**
     * 交付对象在 handoff 里的**挂载位置**。
     *
     * schema 只描述交付对象内部的键与形状，不说明这个对象本身挂在哪一层。
     * 接收端一律读 `handoff.metadata.<key>`（顶层），但模型只看 schema 无法推断这一点
     * —— 它可能把字段放进 `metadata.handoff.<key>`，接收端读不到，报出与真实原因不符的
     * 「缺键」错误（2026-10-29 t_7_mvsg59r7 实测：同一字段挂载层级猜错，两次都报
     * `delivery required: kb_url, page_path`）。
     *
     * 把挂载位置作为**系统事实**与 schema 同源地产出：提示词显式注入、接收端按同一位置读。
     * 不是新增第二套规则，而是把接收端已有的隐含约定显式化。
     */
    readonly mount: DeliveryMount;
}
/** 交付对象相对 handoff 的挂载位置。 */
export type DeliveryMount = 'metadata';
export declare const PT_NESTED_REVIEW_PAGE_SCHEMA: RoleDeliverySchema;
/** Descriptor-bound P validation shared by completion tooling and production receivers. */
export declare function validatePDeliveryAgainstDescriptor(payload: unknown, context: RoleDeliveryContext): string[];
/** The W completion receipt must describe the publication recorded by the trusted writer. */
export declare function publicationInputErrors(role: 'w2' | 'w3', metadata: unknown): string[];
export declare function validatePublicationDeliveryAgainstDescriptor(role: 'w2' | 'w3', payload: unknown, record: PublicationRecord | null, taskId: string): string[];
export declare function validateAdditionalRepoReviews(payload: Record<string, unknown>, context: DeliveryContext): string[];
/** Receives descriptor-bound P/D/PT/DT deliveries and applies the shared role rules. */
export declare function validateV2RoleDelivery(role: V2ReceivingRole, payload: unknown, context: RoleDeliveryContext): string[];
export declare function describeRoleDelivery(role: RoleContractRole, context: RoleDeliveryContext): DeliveryDescriptor;
/**
 * A complete shape the role can start from without inventing the outer keys.
 *
 * Semantic values are placeholders on purpose: the skeleton teaches structure,
 * while the real plan/evidence still has to come from the task. Bindings that
 * the system already owns are filled from the contract, never asked back from
 * the model.
 */
export declare function buildDeliverySkeleton(role: RoleContractRole, context: RoleDeliveryContext, descriptor: DeliveryDescriptor): Readonly<Record<string, unknown>>;
/**
 * Unresolved completion rejections of one task, newest first.
 *
 * A rejection only existed as an event, so the rejected role had to re-derive
 * why it was refused from its own transcript. The projection pairs the rule
 * with the next action for the same reason the gate itself does: a bare
 * refusal is what pushes a model toward bypassing the gate instead of
 * correcting the delivery.
 */
export declare function recentRejections(events: readonly KanbanEvent[], taskId: string, limit?: number): RecentRejection[];
