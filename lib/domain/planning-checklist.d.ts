import type { SpecCardAttachment, SpecCardSections } from './types.js';
import { type PrefetchManifest } from './prefetch-manifest.js';
import { type TddPlanV1 } from './tdd-plan.js';
import { type CapabilitySnapshot, type McpServer } from './capability.js';
import { type ArtifactRef, type PolicyBody, type Versioned } from './execution-contract.js';
export interface SourceEntry {
    type: 'TAPD' | 'Jira' | '其他';
    url: string;
    note: string;
}
export interface PrdCollectionEntry {
    url: string;
    platform?: string;
    status: 'collected' | 'blocked';
    summary: string;
    pages?: string[];
    blockedReason?: string;
    degraded?: boolean;
}
/** Final admission rejects explicit unresolved PRD entries without changing historical parsing. */
export declare function unresolvedPrdErrors(checklist: unknown): string[];
export interface PlaceholderEntry {
    target: string;
    value: string;
    replace: string;
}
/** 决策的源码锚：path 必须已被 prefetch 核验过（manifest.files 或 findings.evidence）。 */
export interface DecisionEvidence {
    path: string;
    lines?: string;
}
export type RequirementConfirmationDecision = 'confirmed' | 'rejected';
/** A dedicated user decision bound to one exact requirement identity. */
export interface RequirementConfirmation {
    version: 1;
    type: 'requirement-confirmation';
    decision: RequirementConfirmationDecision;
    requirementName: string;
}
export interface PlanningClarification {
    q: string;
    a: string;
    evidence?: DecisionEvidence[];
    requirementConfirmation?: RequirementConfirmation;
}
export interface PlanningTargetRepo {
    path: string;
    role: 'primary' | 'additional';
    baseBranch: string;
    baselineSha: string | null;
    targetBranch: string;
    mergeTarget?: string | null;
    executionDir?: string;
    runner?: {
        runner: string;
        source: string;
        command: readonly string[];
    };
    dirtyFiles?: readonly string[];
}
export interface PlanningChecklist {
    /** Unapproved persisted planning data; never executable without explicit confirmation. */
    status?: 'draft';
    /** Unapproved proposal retained with a draft, never an authorization receipt. */
    policyCandidate?: PolicyBody;
    /** Immutable combined checklist/start decision, verified at the route boundary. */
    startApprovalRef?: ArtifactRef;
    requirementName?: string | null;
    spec: SpecCardSections;
    manifest: PrefetchManifest;
    /** Planning-research target repositories. First entry is the primary repo; remainders are additional deliveries. */
    targetRepoPaths?: readonly string[];
    /** Explicit per-repository branch decisions; legacy checklists may omit it. */
    targetRepos?: readonly PlanningTargetRepo[];
    clarifications: PlanningClarification[];
    doubts: Array<{
        q: string;
        resolved: boolean;
        answer?: string;
    }>;
    risks?: Array<{
        description: string;
        source: string;
        mitigation: string;
    }>;
    sources: SourceEntry[];
    prdCollection: PrdCollectionEntry[];
    placeholders?: PlaceholderEntry[];
    greenfield?: boolean;
    /** 旧格式交付分支；与 targetRepos[0].targetBranch 同时存在时必须一致。 */
    targetBranch?: string;
    /** User-approved execution isolation. Defaults to checkout when omitted. */
    executionMode?: 'checkout' | 'in-repo-worktree';
    worktreeName?: string;
    /** TDD 计划（单一决策窗口冻结）：澄清阶段产出，/openspec 人工批准后进 SpecCard。
     *  可选仅为旧记录读取兼容；新澄清保存必须提交有效计划。 */
    tddPlan?: TddPlanV1;
    /** 能力快照（单一决策窗口冻结）：澄清阶段探测，/openspec 只读不探测。
     *  可选：旧清单无此段（新链在 /openspec 强制要求）。 */
    capabilities?: CapabilitySnapshot;
    /** 本需求明确依赖的硬 MCP；缺省或 [] 均无硬依赖，只有列出的缺失项才阻断。 */
    hardMcpDependencies?: McpServer[];
    /** Read-back verified RunnerScan observation bound to this planning save and any policy approval. */
    runnerScanRef?: ArtifactRef;
    /** Produced by the planning service after a scoped userQuestions approval; never accepted as proof without reading approvalRef. */
    executionContract?: {
        version: 2;
        policy: Versioned<PolicyBody>;
        approvalRef: string;
    };
}
export interface ChecklistIdentity {
    version: 1;
    kind: 'checklist-identity';
    ref: string;
    digest: string;
    repoSlug: string;
    requirementName: string | null;
}
export type ChecklistMatchResult = {
    kind: 'match';
} | {
    kind: 'no-match';
} | {
    kind: 'conflict';
};
/**
 * 同一需求身份下的类型化确认冲突。
 *
 * 作用域限定为**精确归一化的需求身份**：只有当 confirmed 与 rejected 两条
 * 记录指向同一个归一化需求名时才构成冲突。不同需求的记录并列不构成冲突。
 *
 * 这与 `checklistMatchesRequest` 的 conflict 分支同源，但作用域不同：后者
 * 相对于「本次请求的需求名」，本函数相对于清单自身声明的需求名。两者都
 * 必须 fail-closed —— 同一需求被同时确认和拒绝时，任何入口都不得建链。
 */
export declare function conflictingRequirementNames(checklist: PlanningChecklist): string[];
/** NFKC + surrounding whitespace removal + internal whitespace collapse; identity comparison only. */
export declare function normalizeChecklistIdentityName(value: string): string;
/** A leading /openspec confirmation suffix is command syntax, not part of requirement identity. */
export declare function normalizeChecklistRequestName(value: string): string;
/** Sole shape contract for typed requirement identity, shared by save, query and tool schema. */
export declare const REQUIREMENT_CONFIRMATION_CONTRACT: {
    readonly version: {
        readonly const: 1;
    };
    readonly type: {
        readonly const: "requirement-confirmation";
    };
    readonly decision: {
        readonly enum: readonly ["confirmed", "rejected"];
    };
    readonly requirementName: {
        readonly type: "string";
        readonly minLength: 1;
    };
};
export declare function validRequirementConfirmation(value: unknown): value is RequirementConfirmation;
/**
 * Third identity tier: only a dedicated typed decision can confirm a requirement.
 * Named checklists additionally require an exact normalized name; null-name checklists
 * require exactly one unique positive typed decision.
 */
export declare function checklistMatchesRequest(checklist: PlanningChecklist, requestText: string): ChecklistMatchResult;
/** Resolve the delivery branch without writing a legacy mirror into the checklist. */
export declare function resolveChecklistDeliveryBranch(checklist: PlanningChecklist): string | null;
/** Resolve the approved baseline branch, falling back only for legacy checklists. */
export declare function resolveChecklistBaseBranch(checklist: PlanningChecklist): string | null;
/** Canonical object shape is shared by save, page serialization and identity digesting. */
export declare function canonicalChecklistSnapshot(checklist: PlanningChecklist): PlanningChecklist;
/** The page machine payload always materializes targetBranch:null for an undeclared branch. */
export declare function checklistDigestOf(checklist: PlanningChecklist): string;
/** repoSlug comes from the KB path, with the checklist's captured repository as fallback. */
export declare function checklistRepoSlug(ref: string, checklist: PlanningChecklist): string | null;
export declare function checklistIdentityOf(ref: string, checklist: PlanningChecklist): ChecklistIdentity | null;
export type ChecklistIdentityAttachmentParse = {
    ok: true;
    value: ChecklistIdentity;
} | {
    ok: false;
    errors: string[];
};
/** Require exactly one versioned identity attachment and reject every malformed field. */
export declare function parseChecklistIdentityAttachment(attachments: readonly SpecCardAttachment[]): ChecklistIdentityAttachmentParse;
/** Fail before any chain or card write when branch assembly changes the checklist decision. */
export declare function validateChecklistBranchAssembly(checklist: PlanningChecklist, assembled: string | null | undefined): string[];
/** Source ids that can be referenced by an approved planning policy; only values present in this checklist are returned. */
export declare function collectPlanningSourceRefs(checklist: PlanningChecklist): string[];
/** Check an untrusted policy candidate against source-backed planning fields without inventing missing values. */
export declare function validatePolicyCandidateForChecklist(raw: unknown, checklist: PlanningChecklist, repoDir: string, baselineSha?: string | null, additionalBaselines?: readonly (string | null)[]): string[];
/** 闸2 禁词表：澄清答案中指代不明的缩写；宁窄后扩，避免误伤正常表述。 */
export declare const FORBIDDEN_SHORTHANDS: string[];
/** 整段近似缩写判定：只看短答案，命中禁词即拒。 */
export declare function shorthandAnswerHit(answer: string): string | undefined;
/** 需求澄清清单 schema 硬校验：返回错误列表（空数组=合法）。清单缺段即拒绝保存（硬闸，主 agent 会话内修正）。
 *  opts.verifiedPaths = 保存边界由服务端核验后显式传入的权威路径集。
 *  传入 undefined = 已持久化清单的 shape-only 校验（调用点无 verifier 上下文）；传入集合（含空集）= 唯一权威，绝不回退到模型提交的 manifest。 */
export declare function validatePlanningChecklist(raw: unknown, opts?: {
    verifiedPaths?: Set<string>;
    newSave?: boolean;
}): string[];
/** 需求澄清清单页标题：与任务卡 title 同源同逻辑（buildChainTitle），保证 KB 可检索。 */
export declare function buildChecklistTitle(c: PlanningChecklist): string;
/** 需求澄清清单落库 body：标题【需求】+ 各段可读 markdown（非裸 JSON）。KB 与临时目录两分支共用。 */
export declare function formatChecklistBody(c: PlanningChecklist): string;
/** 从清单页原文提取机读 PlanningChecklist（无损恢复路径）：无段/损坏/校验不过一律返回 null，
 *  由调用方回退 legacy LLM 重建流程。domain 纯函数，无副作用。 */
export declare function extractChecklistJson(pageMd: string): PlanningChecklist | null;
/** Preserve machine payload validity separately from checkpoint matching so invalid saved data fails closed. */
export declare function parseChecklistJson(pageMd: string): {
    present: boolean;
    checklist: PlanningChecklist | null;
};
/** PRD 链接域名路由：已知平台直接判定，其余返回 null 交 LLM 自判。 */
export declare function routePrdPlatform(url: string): string | null;
/** PRD 原文切片：优先按一级标题（# 开头）切章，单片超 maxBytes 按行硬切。
 *  默认 45KB/片（wiki 大文档拆页惯例，低于服务端 body 上限留余量）。 */
export declare function slicePrdMarkdown(md: string, maxBytes?: number): string[];
