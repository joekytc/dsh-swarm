// src/domain/planning-checklist.ts
import { isAbsoluteLocalPath, localPathComparisonKey } from './path-containment.js';
import type { SpecCardAttachment, SpecCardSections } from './types.js';
import { validatePrefetchManifest, type PrefetchManifest } from './prefetch-manifest.js';
import { buildChainTitle } from './kanban-service.js';
import { isSafeBranchName } from './branch-name.js';
import { activeTddCommand, formatTddPlanFull, validateTddPlan, type TddPlanV1 } from './tdd-plan.js';
import { formatCapabilitySnapshot, MCP_SERVERS, validateCapabilitySnapshot, type CapabilitySnapshot, type McpServer } from './capability.js';
import { validatePolicy } from './contract-policy.js';
import { canonicalDigest, validateBranchSemantics, type ArtifactRef, type PolicyBody, type Versioned } from './execution-contract.js';
import { buildRepoSlug } from './memory.js';

export interface SourceEntry { type: 'TAPD' | 'Jira' | '其他'; url: string; note: string }
export interface PrdCollectionEntry {
  url: string;
  platform?: string; // feishu | wecom | modao | 其他（域名路由或 LLM 判定）
  status: 'collected' | 'blocked';
  summary: string; // 采集摘要：采了什么 + 关键信息 + 缺口
  pages?: string[]; // PRD 原文切片 KB 页路径
  blockedReason?: string; // status=blocked 必填：登录态 | 缺技能 | 404 | 其他
  degraded?: boolean; // 截图 >5MB 或写入失败 → 降级留痕
}

/** Final admission rejects explicit unresolved PRD entries without changing historical parsing. */
export function unresolvedPrdErrors(checklist: unknown): string[] {
  if (!checklist || typeof checklist !== 'object' || !Array.isArray((checklist as { prdCollection?: unknown }).prdCollection)) return [];
  return (checklist as { prdCollection: unknown[] }).prdCollection.flatMap((entry, index) =>
    entry && typeof entry === 'object' && (entry as { status?: unknown }).status === 'blocked'
      ? [`checklist.prdCollection[${index}] blocked: PRD 相关内容未解决；补齐后再保存最终清单或建链`] : []);
}
export interface PlaceholderEntry { target: string; value: string; replace: string }
/** 决策的源码锚：path 必须已被 prefetch 核验过（manifest.files 或 findings.evidence）。 */
export interface DecisionEvidence { path: string; lines?: string }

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
  runner?: { runner: string; source: string; command: readonly string[] };
  dirtyFiles?: readonly string[];
}

export interface PlanningChecklist {
  /** Unapproved persisted planning data; never executable without explicit confirmation. */
  status?: 'draft';
  /** Unapproved proposal retained with a draft, never an authorization receipt. */
  policyCandidate?: PolicyBody;
  /** Immutable combined checklist/start decision, verified at the route boundary. */
  startApprovalRef?: ArtifactRef;
  requirementName?: string | null; // 可选：机读恢复使用 null；/plan: rest 首句与任务卡 title 同源
  spec: SpecCardSections;
  manifest: PrefetchManifest; // 复用 PrefetchManifest schema（repo.files 为预取基线，findings 为源码证据）
  /** Planning-research target repositories. First entry is the primary repo; remainders are additional deliveries. */
  targetRepoPaths?: readonly string[];
  /** Explicit per-repository branch decisions; legacy checklists may omit it. */
  targetRepos?: readonly PlanningTargetRepo[];
  clarifications: PlanningClarification[];
  doubts: Array<{ q: string; resolved: boolean; answer?: string }>;
  risks?: Array<{ description: string; source: string; mitigation: string }>; // guidance 第4条风险登记的落库位；description=风险描述，source=来源决定，mitigation=缓解思路
  sources: SourceEntry[]; // 闸1：需求来源必挂；确无来源录 [{type:'其他', url:'', note:'无来源+原因'}]
  prdCollection: PrdCollectionEntry[]; // 闸3：用户提供的每条 PRD 链接登记 + 采集状态
  placeholders?: PlaceholderEntry[]; // 后端未就绪项占位策略集中声明；无则省略或 []
  greenfield?: boolean; // 绿地：目标目录无 .git（全新项目，无仓库源码）；D 阶段 git init 建仓前置。纯声明触发，目录状态不参与判定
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
  executionContract?: { version: 2; policy: Versioned<PolicyBody>; approvalRef: string };
}

export interface ChecklistIdentity {
  version: 1;
  kind: 'checklist-identity';
  ref: string;
  digest: string;
  repoSlug: string;
  requirementName: string | null;
}

export type ChecklistMatchResult =
  | { kind: 'match' }
  | { kind: 'no-match' }
  | { kind: 'conflict' };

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
export function conflictingRequirementNames(checklist: PlanningChecklist): string[] {
  const byName = new Map<string, { confirmed: number; rejected: number }>();
  for (const item of checklist.clarifications) {
    const confirmation = item.requirementConfirmation;
    if (!validRequirementConfirmation(confirmation)) continue;
    const name = normalizeChecklistIdentityName(confirmation.requirementName);
    const bucket = byName.get(name) ?? { confirmed: 0, rejected: 0 };
    if (confirmation.decision === 'confirmed') bucket.confirmed += 1;
    else bucket.rejected += 1;
    byName.set(name, bucket);
  }
  return [...byName.entries()]
    .filter(([, bucket]) => bucket.confirmed > 0 && bucket.rejected > 0)
    .map(([name]) => name);
}

/** NFKC + surrounding whitespace removal + internal whitespace collapse; identity comparison only. */
export function normalizeChecklistIdentityName(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}

/** A leading /openspec confirmation suffix is command syntax, not part of requirement identity. */
export function normalizeChecklistRequestName(value: string): string {
  return normalizeChecklistIdentityName(value.replace(/\s*(确认|开干|开跑|开始|go)\s*$/i, ''));
}

/** Sole shape contract for typed requirement identity, shared by save, query and tool schema. */
export const REQUIREMENT_CONFIRMATION_CONTRACT = {
  version: { const: 1 },
  type: { const: 'requirement-confirmation' },
  decision: { enum: ['confirmed', 'rejected'] },
  requirementName: { type: 'string', minLength: 1 },
} as const;

export function validRequirementConfirmation(value: unknown): value is RequirementConfirmation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const expectedKeys = Object.keys(REQUIREMENT_CONFIRMATION_CONTRACT).sort();
  const keys = Object.keys(record).sort();
  return keys.length === expectedKeys.length
    && keys.every((key, index) => key === expectedKeys[index])
    && record['version'] === REQUIREMENT_CONFIRMATION_CONTRACT.version.const
    && record['type'] === REQUIREMENT_CONFIRMATION_CONTRACT.type.const
    && (REQUIREMENT_CONFIRMATION_CONTRACT.decision.enum as readonly unknown[]).includes(record['decision'])
    && typeof record['requirementName'] === 'string'
    && normalizeChecklistIdentityName(record['requirementName']).length > 0;
}

/**
 * Third identity tier: only a dedicated typed decision can confirm a requirement.
 * Named checklists additionally require an exact normalized name; null-name checklists
 * require exactly one unique positive typed decision.
 */
export function checklistMatchesRequest(checklist: PlanningChecklist, requestText: string): ChecklistMatchResult {
  const requested = normalizeChecklistRequestName(requestText);
  if (!requested) return { kind: 'no-match' };
  const name = checklist.requirementName == null ? null : normalizeChecklistIdentityName(checklist.requirementName);
  if (name !== null && name !== requested) return { kind: 'no-match' };

  const decisions = checklist.clarifications
    .map(item => item.requirementConfirmation)
    .filter(validRequirementConfirmation)
    .filter(item => normalizeChecklistIdentityName(item.requirementName) === requested);
  const confirmed = decisions.filter(item => item.decision === 'confirmed');
  const rejected = decisions.filter(item => item.decision === 'rejected');
  if (confirmed.length > 0 && rejected.length > 0) return { kind: 'conflict' };
  // New records are selected by exact name; the start artifact/UI is checked at the
  // execution boundary. Selecting a draft is never an authorization to execute it.
  if (name !== null && (checklist.status === 'draft' || checklist.startApprovalRef)
    && rejected.length === 0) return { kind: 'match' };
  if (name === null) return confirmed.length === 1 && rejected.length === 0 ? { kind: 'match' } : { kind: 'no-match' };
  return confirmed.length > 0 ? { kind: 'match' } : { kind: 'no-match' };
}

/** Diagnose disagreement between the historical field and the primary repository. */
function branchSemanticsConflict(legacy: unknown, primary: unknown): string | null {
  if (typeof legacy === 'string' && legacy.trim() && typeof primary === 'string' && legacy.trim() !== primary.trim())
    return '[branch-semantics-conflict] checklist.targetBranch must match targetRepos[0].targetBranch; correct the delivery branch and retry';
  return null;
}

/** Resolve the delivery branch without writing a legacy mirror into the checklist. */
export function resolveChecklistDeliveryBranch(checklist: PlanningChecklist): string | null {
  return checklist.targetRepos?.[0]?.targetBranch?.trim() || checklist.targetBranch?.trim() || null;
}

/** Resolve the approved baseline branch, falling back only for legacy checklists. */
export function resolveChecklistBaseBranch(checklist: PlanningChecklist): string | null {
  return checklist.targetRepos?.[0]?.baseBranch?.trim() || resolveChecklistDeliveryBranch(checklist);
}

/** Canonical object shape is shared by save, page serialization and identity digesting. */
export function canonicalChecklistSnapshot(checklist: PlanningChecklist): PlanningChecklist {
  const targetBranch = checklist.targetBranch?.trim() || null;
  return {
    requirementName: checklist.requirementName?.trim() || null,
    ...(checklist.status === 'draft' ? { status: 'draft' as const } : {}),
    ...(checklist.policyCandidate ? { policyCandidate: checklist.policyCandidate } : {}),
    ...(checklist.startApprovalRef ? { startApprovalRef: checklist.startApprovalRef } : {}),
    spec: checklist.spec,
    manifest: checklist.manifest,
    ...(checklist.targetRepoPaths?.length ? { targetRepoPaths: checklist.targetRepoPaths } : {}),
    ...(checklist.targetRepos !== undefined ? { targetRepos: checklist.targetRepos.map(repo => ({ ...repo })) } : {}),
    clarifications: checklist.clarifications,
    doubts: checklist.doubts,
    risks: checklist.risks ?? [],
    sources: checklist.sources,
    prdCollection: checklist.prdCollection ?? [],
    placeholders: checklist.placeholders ?? [],
    greenfield: checklist.greenfield ?? false,
    ...(targetBranch ? { targetBranch } : {}),
    ...(checklist.executionMode ? { executionMode: checklist.executionMode } : {}),
    ...(checklist.worktreeName ? { worktreeName: checklist.worktreeName.trim() } : {}),
    hardMcpDependencies: checklist.hardMcpDependencies ?? [],
    ...(checklist.tddPlan ? { tddPlan: checklist.tddPlan } : {}),
    ...(checklist.capabilities ? { capabilities: checklist.capabilities } : {}),
    ...(checklist.runnerScanRef ? { runnerScanRef: checklist.runnerScanRef } : {}),
    ...(checklist.executionContract ? { executionContract: checklist.executionContract } : {}),
  };
}

/** The page machine payload always materializes targetBranch:null for an undeclared branch. */
export function checklistDigestOf(checklist: PlanningChecklist): string {
  return canonicalDigest({ ...canonicalChecklistSnapshot(checklist), targetBranch: checklist.targetBranch?.trim() || null });
}

/** repoSlug comes from the KB path, with the checklist's captured repository as fallback. */
export function checklistRepoSlug(ref: string, checklist: PlanningChecklist): string | null {
  const remote = /^projects\/([a-z0-9-]+)\/checklists\//.exec(ref);
  if (remote) return remote[1] ?? null;
  return buildRepoSlug(checklist.manifest.repo.localPath);
}

export function checklistIdentityOf(ref: string, checklist: PlanningChecklist): ChecklistIdentity | null {
  const repoSlug = checklistRepoSlug(ref, checklist);
  if (!repoSlug) return null;
  return {
    version: 1,
    kind: 'checklist-identity',
    ref,
    digest: checklistDigestOf(checklist),
    repoSlug,
    requirementName: checklist.requirementName?.trim() || null,
  };
}

export type ChecklistIdentityAttachmentParse =
  | { ok: true; value: ChecklistIdentity }
  | { ok: false; errors: string[] };

/** Require exactly one versioned identity attachment and reject every malformed field. */
export function parseChecklistIdentityAttachment(attachments: readonly SpecCardAttachment[]): ChecklistIdentityAttachmentParse {
  const matches = attachments.filter(item => item.name === 'checklist-identity');
  const errors: string[] = [];
  if (matches.length !== 1) errors.push(`checklist-identity attachment must occur exactly one time; got ${matches.length}`);
  if (matches.length !== 1) return { ok: false, errors };
  const attachment = matches[0]!;
  if (attachment.kind !== 'other') errors.push('checklist-identity attachment kind must be "other"');
  let raw: unknown;
  try {
    raw = JSON.parse(attachment.ref);
  } catch {
    return { ok: false, errors: [...errors, 'checklist-identity attachment ref must be valid JSON'] };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: [...errors, 'checklist-identity attachment must contain a JSON object'] };
  }
  const identity = raw as Record<string, unknown>;
  const expectedKeys = ['digest', 'kind', 'ref', 'repoSlug', 'requirementName', 'version'];
  const keys = Object.keys(identity).sort();
  if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])) {
    errors.push(`checklist-identity attachment fields must be exactly ${expectedKeys.join(', ')}`);
  }
  if (identity['version'] !== 1) errors.push('checklist-identity.version must equal 1');
  if (identity['kind'] !== 'checklist-identity') errors.push('checklist-identity.kind must equal "checklist-identity"');
  if (typeof identity['ref'] !== 'string' || !identity['ref'].trim()) errors.push('checklist-identity.ref must be a non-empty string');
  if (typeof identity['digest'] !== 'string' || !/^[0-9a-f]{64}$/.test(identity['digest'])) errors.push('checklist-identity.digest must be 64 lowercase hexadecimal characters');
  if (typeof identity['repoSlug'] !== 'string' || !/^[a-z0-9-]+$/.test(identity['repoSlug'])) errors.push('checklist-identity.repoSlug must match [a-z0-9-]+');
  if (identity['requirementName'] !== null
    && (typeof identity['requirementName'] !== 'string' || !normalizeChecklistIdentityName(identity['requirementName']).length)) {
    errors.push('checklist-identity.requirementName must be null or a non-empty string');
  }
  if (typeof identity['ref'] === 'string') {
    let expectedRepoSlug: string | null = null;
    const remote = /^projects\/([a-z0-9-]+)\/checklists\//.exec(identity['ref']);
    if (remote) expectedRepoSlug = remote[1] ?? null;
    if (expectedRepoSlug !== null && identity['repoSlug'] !== expectedRepoSlug) {
      errors.push('checklist-identity.repoSlug must match the repository namespace in ref');
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: identity as unknown as ChecklistIdentity };
}

/** Fail before any chain or card write when branch assembly changes the checklist decision. */
export function validateChecklistBranchAssembly(checklist: PlanningChecklist, assembled: string | null | undefined): string[] {
  const declared = resolveChecklistDeliveryBranch(checklist);
  const value = assembled?.trim() || null;
  if (declared && !value) {
    return [`targetBranch assembly lost: checklist declares ${JSON.stringify(declared)} but spec-card assembly produced null`];
  }
  if (declared && value && declared !== value) {
    return [`targetBranch assembly mismatch: checklist declares ${JSON.stringify(declared)} but spec-card assembly produced ${JSON.stringify(value)}`];
  }
  return [];
}

/** Source ids that can be referenced by an approved planning policy; only values present in this checklist are returned. */
export function collectPlanningSourceRefs(checklist: PlanningChecklist): string[] {
  const refs = new Set<string>();
  const add = (value: unknown) => { if (typeof value === 'string' && value.trim()) refs.add(value.trim()); };
  add(checklist.manifest.repo.localPath);
  for (const file of checklist.manifest.files ?? []) add(file.path);
  for (const finding of checklist.manifest.findings ?? []) for (const evidence of finding.evidence ?? []) add(evidence.path);
  for (const clarification of checklist.clarifications ?? []) for (const evidence of clarification.evidence ?? []) add(evidence.path);
  for (const source of checklist.sources ?? []) add(source.url);
  for (const page of checklist.prdCollection ?? []) { add(page.url); for (const path of page.pages ?? []) add(path); }
  if (checklist.tddPlan?.existingRunner) {
    add(checklist.tddPlan.existingRunner.source);
    for (const evidence of checklist.tddPlan.existingRunner.evidence) add(evidence);
  }
  if (checklist.tddPlan?.plan) {
    add(checklist.tddPlan.plan.source);
    for (const file of checklist.tddPlan.plan.writeFiles) add(file.path);
    for (const file of checklist.tddPlan.plan.testFiles) add(file);
    for (const file of checklist.tddPlan.plan.implementationFiles ?? []) add(file);
  }
  if (checklist.tddPlan?.unavailable) for (const evidence of checklist.tddPlan.unavailable.evidence) add(evidence);
  if (checklist.runnerScanRef) add(`runnerScan:${checklist.runnerScanRef.sha256}`);
  return [...refs].sort();
}

/** Check an untrusted policy candidate against source-backed planning fields without inventing missing values. */
export function validatePolicyCandidateForChecklist(
  raw: unknown,
  checklist: PlanningChecklist,
  repoDir: string,
  baselineSha?: string | null,
  additionalBaselines: readonly (string | null)[] = [],
): string[] {
  const errors: string[] = [];
  const checked = validatePolicy(raw);
  if (!checked.ok) return [`policyCandidate ${checked.code} at ${checked.paths.join(', ') || '$'}: ${checked.nextAction}`];
  const policy = checked.value;
  if (policy.repo.repoDir !== repoDir) errors.push('policyCandidate.repo.repoDir must match the captured planning repository');
  if (policy.repo.commonGitDir !== null) errors.push('policyCandidate.repo.commonGitDir must remain null until a source-backed Git common directory is available');
  const paths = checklist.targetRepoPaths;
  if (paths && (paths.length !== (checklist.targetRepos?.length ?? 1)
    || paths.some((path, index) => path !== (checklist.targetRepos?.[index]?.path ?? repoDir)))) {
    errors.push('[target-repos-order] checklist.targetRepoPaths must match the approved repositories; supply targetRepos for every repository in order and retry');
  }
  const primary = checklist.targetRepos?.[0];
  const declaredBranch = resolveChecklistDeliveryBranch(checklist);
  if (!declaredBranch) errors.push('checklist.targetBranch must be explicitly confirmed before approving a policy candidate');
  else if (policy.repo.targetBranch !== declaredBranch) errors.push('policyCandidate.repo.targetBranch must match the explicitly confirmed checklist delivery branch');
  if (primary) {
    const conflict = branchSemanticsConflict(checklist.targetBranch, primary.targetBranch);
    if (conflict) errors.push(conflict);
    if (primary.path !== repoDir) errors.push('policyCandidate.repo.repoDir must match targetRepos[0].path; correct the repository and retry');
    if (policy.repo.baseBranch !== primary.baseBranch.trim()) errors.push('policyCandidate.repo.baseBranch must match targetRepos[0].baseBranch; correct it and retry');
    if (policy.repo.mergeTarget !== primary.mergeTarget) errors.push('policyCandidate.repo.mergeTarget must match targetRepos[0].mergeTarget; correct it and retry');
    if (policy.repo.executionDir !== primary.executionDir) errors.push('policyCandidate.repo.executionDir must match targetRepos[0].executionDir; correct it and retry');
    if (primary.baselineSha !== null && primary.baselineSha !== policy.repo.baselineSha) errors.push('checklist.targetRepos[0].baselineSha must match the read-only TDD preflight baseline; refresh the baseline and retry');
  } else if (policy.repo.baseBranch !== undefined || policy.repo.mergeTarget !== undefined || policy.repo.executionDir !== undefined) {
    errors.push('policyCandidate.repo branch and execution directory fields require an explicit checklist.targetRepos entry; supply it and retry');
  }
  const declaredAdditional = checklist.targetRepos?.slice(1) ?? [];
  const policyAdditional = policy.additionalRepos ?? [];
  const mismatch = (index: number, field: string, expected: unknown, actual: unknown) =>
    `[policy-additional-mismatch] policy.additionalRepos[${index}].${field} must match the approved checklist value ${JSON.stringify(expected)} (got ${JSON.stringify(actual)}); correct the policy and retry`;
  if (policyAdditional.length !== declaredAdditional.length) {
    errors.push(`[policy-additional-mismatch] policy.additionalRepos must contain exactly ${declaredAdditional.length} approved additional repos in order (got ${policyAdditional.length}); correct the policy and retry`);
  } else {
    policyAdditional.forEach((binding, index) => {
      const approved = declaredAdditional[index]!;
      const observed = additionalBaselines[index];
      if (observed !== undefined && approved.baselineSha !== null && observed !== approved.baselineSha) {
        errors.push(`checklist.targetRepos[${index + 1}].baselineSha must match the read-only TDD preflight baseline; refresh the baseline and retry`);
      }
      const expectedBaseline = observed === undefined ? approved.baselineSha : observed;
      if (binding.repoDir !== approved.path) errors.push(mismatch(index, 'repoDir', approved.path, binding.repoDir));
      if (binding.commonGitDir !== null) errors.push(mismatch(index, 'commonGitDir', null, binding.commonGitDir));
      if ((binding.executionMode ?? 'checkout') !== (checklist.executionMode ?? 'checkout')) {
        errors.push(mismatch(index, 'executionMode', checklist.executionMode ?? 'checkout', binding.executionMode));
      }
      const worktreeName = checklist.worktreeName?.trim() || undefined;
      if (binding.worktreeName !== worktreeName) errors.push(mismatch(index, 'worktreeName', worktreeName, binding.worktreeName));
      if (binding.targetBranch !== approved.targetBranch.trim()) errors.push(mismatch(index, 'targetBranch', approved.targetBranch, binding.targetBranch));
      if (binding.baseBranch !== approved.baseBranch.trim()) errors.push(mismatch(index, 'baseBranch', approved.baseBranch, binding.baseBranch));
      if (binding.mergeTarget !== approved.mergeTarget) errors.push(mismatch(index, 'mergeTarget', approved.mergeTarget, binding.mergeTarget));
      if ((binding.executionDir ?? undefined) !== (approved.executionDir ?? undefined)) errors.push(mismatch(index, 'executionDir', approved.executionDir, binding.executionDir));
      if (binding.baselineSha !== expectedBaseline) {
        errors.push(mismatch(index, 'baselineSha', expectedBaseline, binding.baselineSha));
      }
    });
  }
  const policyExecutionMode = policy.repo.executionMode ?? 'checkout';
  const checklistExecutionMode = checklist.executionMode ?? 'checkout';
  if (policyExecutionMode !== checklistExecutionMode) errors.push('policyCandidate.repo.executionMode must match the explicitly confirmed checklist.executionMode');
  if ((policy.repo.worktreeName ?? null) !== (checklist.worktreeName?.trim() || null)) errors.push('policyCandidate.repo.worktreeName must match the explicitly confirmed checklist.worktreeName');
  if (checklistExecutionMode === 'in-repo-worktree' && !checklist.worktreeName?.trim()) errors.push('checklist.worktreeName is required when executionMode is in-repo-worktree');
  if (checklistExecutionMode === 'checkout' && checklist.worktreeName?.trim()) errors.push('checklist.worktreeName is only allowed with executionMode in-repo-worktree');
  if (baselineSha !== undefined && policy.repo.baselineSha !== baselineSha) errors.push('policyCandidate.repo.baselineSha must match the read-only TDD preflight baseline');
  if (policy.targets.length !== checklist.spec.user_stories.length
    || policy.targets.some((target, index) => target.text !== checklist.spec.user_stories[index])) {
    errors.push('policyCandidate.targets must preserve the checklist user_stories one-to-one and in order');
  }
  if (checklist.tddPlan?.mode === 'unavailable') {
    errors.push('an unavailable TDD disposition cannot be approved from an unrecognized-runner scan alone; submit a runnable P/user candidate or retain the block');
  } else if (checklist.tddPlan?.docsOnly === true) {
    if (!policy.runnerConstraints.includes('tddPlan.docsOnly=true')) errors.push('policyCandidate.runnerConstraints must explicitly bind tddPlan.docsOnly=true');
  } else if (checklist.tddPlan?.mode === 'tdd') {
    const runner = activeTddCommand(checklist.tddPlan);
    const marker = runner ? `runner=${runner.runner}; source=${runner.source}; command=${JSON.stringify(runner.command)}` : null;
    if (!marker || !policy.runnerConstraints.includes(marker)) errors.push('policyCandidate.runnerConstraints must include the exact TDD runner, source and argv binding');
  }
  if (policy.runnerConstraintKinds) {
    // Only a runner found in the existing project can be labeled a recommendation.
    // A bootstrap runner/command was part of the user-approved setup plan.
    const runner = checklist.tddPlan?.mode === 'tdd' && checklist.tddPlan.existingRunner
      ? activeTddCommand(checklist.tddPlan) : null;
    const marker = runner ? `runner=${runner.runner}; source=${runner.source}; command=${JSON.stringify(runner.command)}` : null;
    policy.runnerConstraintKinds.forEach((kind, index) => {
      if (kind === 'project-recommendation' && (!marker || policy.runnerConstraints[index] !== marker)) {
        errors.push(`policyCandidate.runnerConstraintKinds[${index}] project recommendation must match the source-backed TDD plan`);
      }
    });
  }
  const expectedGrants = checklist.tddPlan?.plan
    ? Object.entries(checklist.tddPlan.plan.devDependencies).map(([name, requestedRange]) => ({ name, requestedRange, scope: 'project-dev' as const, installDir: '.' }))
    : [];
  if (canonicalPlanningJson(policy.dependencyGrants) !== canonicalPlanningJson(expectedGrants)) {
    errors.push('policyCandidate.dependencyGrants must exactly match the declared TDD plan dependencies');
  }
  const sourceRefs = new Set(collectPlanningSourceRefs(checklist));
  const plannedFiles = new Set([
    ...(checklist.tddPlan?.plan?.testFiles ?? []),
    ...(checklist.tddPlan?.plan?.implementationFiles ?? []),
    ...(checklist.tddPlan?.plan?.writeFiles.map(file => file.path) ?? []),
  ]);
  for (const path of policy.exactFiles) {
    if (!sourceRefs.has(path) && !plannedFiles.has(path)) errors.push(`policyCandidate.exactFiles contains ${path} without a checklist or TDD-plan source`);
  }
  const requiredEffects = [
    ...(checklist.tddPlan?.plan?.writeFiles.map(file => `writeFile:${file.path}`) ?? []),
    ...(checklist.tddPlan?.plan?.installCommand.length ? [`installCommand:${JSON.stringify(checklist.tddPlan.plan.installCommand)}`] : []),
  ];
  for (const effect of requiredEffects) if (!policy.environmentEffects.includes(effect)) errors.push(`policyCandidate.environmentEffects must include ${effect}`);
  return errors;
}

function canonicalPlanningJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalPlanningJson).join(',') + ']';
  const record = value as Record<string, unknown>;
  return '{' + Object.keys(record).sort().map(key => JSON.stringify(key) + ':' + canonicalPlanningJson(record[key])).join(',') + '}';
}

const STR_FIELDS: Array<[string, keyof SpecCardSections]> = [
  ['problem', 'problem'], ['solution', 'solution'], ['testing', 'testing'], ['out_of_scope', 'out_of_scope'],
];
const ARR_FIELDS: Array<[string, keyof SpecCardSections]> = [['user_stories', 'user_stories'], ['impl_decisions', 'impl_decisions']];

/** 闸2 禁词表：澄清答案中指代不明的缩写；宁窄后扩，避免误伤正常表述。 */
export const FORBIDDEN_SHORTHANDS = ['按推荐', '同上', '见上', '同前', '如前所述', 'same as above', 'ditto', 'see above'];

/** 短答案阈值：只有整段答案都落在这个长度内才按“缩写”判定。
 *  长正文里出现「用户回复『都按推荐』确认」是来源说明，不是偷懒（实测误拒 6 条）。 */
const SHORTHAND_ANSWER_MAX = 24;

function normalizeShorthandText(text: string): string {
  return text.toLowerCase().replace(/[\s"'“”‘’「」『』（）()【】\[\]{}<>《》.,，。；;：:!！?？、/\\|~`-]/g, '');
}

/** 整段近似缩写判定：只看短答案，命中禁词即拒。 */
export function shorthandAnswerHit(answer: string): string | undefined {
  const compact = normalizeShorthandText(answer);
  if (!compact || compact.length > SHORTHAND_ANSWER_MAX) return undefined;
  return FORBIDDEN_SHORTHANDS.find((w) => compact.includes(normalizeShorthandText(w)));
}

/** 需求澄清清单 schema 硬校验：返回错误列表（空数组=合法）。清单缺段即拒绝保存（硬闸，主 agent 会话内修正）。
 *  opts.verifiedPaths = 保存边界由服务端核验后显式传入的权威路径集。
 *  传入 undefined = 已持久化清单的 shape-only 校验（调用点无 verifier 上下文）；传入集合（含空集）= 唯一权威，绝不回退到模型提交的 manifest。 */
export function validatePlanningChecklist(raw: unknown, opts: { verifiedPaths?: Set<string>; newSave?: boolean } = {}): string[] {
  const errors: string[] = [];
  if (typeof raw !== 'object' || raw === null) return ['checklist must be an object'];
  const c = raw as Record<string, unknown>;
  if (c.status !== undefined && c.status !== 'draft') errors.push('checklist.status must be draft when present');
  // requirementName（可选）：存在则须为非空 string
  if ('requirementName' in c && c['requirementName'] !== null
    && (typeof c['requirementName'] !== 'string' || !(c['requirementName'] as string).trim())) {
    errors.push('checklist.requirementName must be a non-empty string when present');
  }
  // spec 六段
  const spec = c['spec'] as Record<string, unknown> | undefined;
  if (typeof spec !== 'object' || spec === null) {
    errors.push('checklist.spec required');
  } else {
    for (const [label, key] of STR_FIELDS) {
      if (typeof spec[key] !== 'string' || (spec[key] as string).trim().length === 0) {
        errors.push(`checklist.spec.${label} must be a non-empty string (got: ${JSON.stringify(spec[key])})`);
      }
    }
    for (const [label, key] of ARR_FIELDS) {
      const arr: unknown = spec[key];
      if (!Array.isArray(arr)) {
        errors.push(`checklist.spec.${label} must be an array of plain strings (got: ${JSON.stringify(arr)})`);
        continue;
      }
      // 校验器错误文案是模型的 prompt（2026-09-04 二次复发：对象数组只回裸文案，模型零回显无法自纠）——
      // 必须带 got: 回显 + 拍平指引。判定逻辑不变：非数组或含非字符串元素即拒。
      const badIdx = arr.findIndex((v) => typeof v !== 'string');
      if (badIdx >= 0) {
        errors.push(`checklist.spec.${label} must be an array of plain strings; element ${badIdx} is not a string (got: ${JSON.stringify(arr[badIdx])}). Flatten objects into one sentence per element, e.g. "As a <role>, I want <capability>, so that <benefit>" for ${label}`);
      }
    }
  }
  // manifest 复用 PrefetchManifest schema
  errors.push(...validatePrefetchManifest(c['manifest']).map((e) => 'checklist.' + e));
  if (c['targetRepoPaths'] !== undefined) {
    const paths = c['targetRepoPaths'];
    if (!Array.isArray(paths) || paths.some((p) => typeof p !== 'string' || !p.trim())) {
      errors.push('checklist.targetRepoPaths must be an array of non-empty strings');
    }
  }
  if (c['targetRepos'] !== undefined) {
    if (!Array.isArray(c['targetRepos'])) errors.push('checklist.targetRepos must be an array; supply repository entries and retry');
    else c['targetRepos'].forEach((value: unknown, index: number) => {
      const path = `checklist.targetRepos[${index}]`;
      if (!value || typeof value !== 'object' || Array.isArray(value)) { errors.push(`${path} must be a repository object; provide its declared fields and retry`); return; }
      const repo = value as Record<string, unknown>;
      const keys = ['path', 'role', 'baseBranch', 'baselineSha', 'targetBranch', 'mergeTarget', 'executionDir', 'runner', 'dirtyFiles'];
      const extra = Object.keys(repo).find(key => !keys.includes(key));
      if (extra) errors.push(`${path}.${extra} is unknown; remove the field and retry`);
      if (!isAbsoluteLocalPath(repo.path)) errors.push(`${path}.path must be absolute; provide the captured repository path and retry`);
      if (repo.role !== 'primary' && repo.role !== 'additional') errors.push(`${path}.role must be primary or additional; correct it and retry`);
      for (const key of ['baseBranch', 'targetBranch'] as const) {
        if (typeof repo[key] !== 'string' || !isSafeBranchName((repo[key] as string).trim())) errors.push(`${path}.${key} must be a valid non-empty branch; provide one and retry`);
      }
      if (!Object.hasOwn(repo, 'baselineSha') || (repo.baselineSha !== null && (typeof repo.baselineSha !== 'string' || !repo.baselineSha.trim()))) errors.push(`${path}.baselineSha must be a non-empty SHA or null; correct it and retry`);
      if (repo.mergeTarget !== undefined && repo.mergeTarget !== null && (typeof repo.mergeTarget !== 'string' || !isSafeBranchName(repo.mergeTarget.trim()))) errors.push(`${path}.mergeTarget must be a valid branch or null; correct it and retry`);
      if (repo.executionDir !== undefined && !isAbsoluteLocalPath(repo.executionDir)) errors.push(`${path}.executionDir must be absolute; provide an absolute path and retry`);
      if (repo.dirtyFiles !== undefined && (!Array.isArray(repo.dirtyFiles) || repo.dirtyFiles.some(value => typeof value !== 'string' || !value.trim()))) errors.push(`${path}.dirtyFiles must contain non-empty strings; correct it and retry`);
      if (repo.runner !== undefined) {
        const runner = repo.runner as Record<string, unknown> | null;
        if (!runner || typeof runner !== 'object' || Array.isArray(runner) || Object.keys(runner).sort().join(',') !== 'command,runner,source'
          || typeof runner.runner !== 'string' || !runner.runner.trim() || typeof runner.source !== 'string' || !runner.source.trim()
          || !Array.isArray(runner.command) || runner.command.some(value => typeof value !== 'string' || !value.trim())) errors.push(`${path}.runner must contain runner, source and command; correct it and retry`);
      }
      if (typeof repo.baseBranch === 'string' && typeof repo.targetBranch === 'string' && (repo.mergeTarget === undefined || repo.mergeTarget === null || typeof repo.mergeTarget === 'string')) {
        const issue = validateBranchSemantics({ baseBranch: repo.baseBranch.trim(), targetBranch: repo.targetBranch.trim(), ...(repo.mergeTarget === undefined ? {} : { mergeTarget: repo.mergeTarget === null ? null : repo.mergeTarget.trim() }) });
        if (issue) errors.push(`[${issue.code}] ${path}: ${issue.nextAction}`);
      }
    });
    const entries = Array.isArray(c['targetRepos']) ? c['targetRepos'] : [];
    if (entries.length === 0) {
      errors.push('[target-repos-missing] checklist.targetRepos must contain at least one approved repository; provide the primary entry and retry');
    } else {
      const roles = entries.map(entry => entry?.role);
      if (roles[0] !== 'primary' || roles.filter(role => role === 'primary').length !== 1) {
        errors.push('[target-repos-primary-first] checklist.targetRepos[0].role must be primary and no other entry may be primary; correct the roles and retry');
      }
      const paths = entries.map(entry => entry?.path);
      if (new Set(paths.map(value => isAbsoluteLocalPath(value) ? localPathComparisonKey(value) : value)).size !== paths.length) {
        errors.push('[target-repos-duplicate] checklist.targetRepos paths must be unique; remove the duplicate repository and retry');
      }
      if (Array.isArray(c['targetRepoPaths']) && (c['targetRepoPaths'].length !== paths.length
        || c['targetRepoPaths'].some((value: unknown, index: number) => value !== paths[index]))) {
        errors.push('[target-repos-order] checklist.targetRepoPaths must match checklist.targetRepos paths in exact order; correct both lists and retry');
      }
    }
    const first = entries[0];
    const conflict = branchSemanticsConflict(c['targetBranch'], first?.targetBranch);
    if (conflict) errors.push(conflict);
  }
  // 三态：undefined = 仅形状校验（已持久化清单消费者，无 verifier 上下文）；
  // 显式集合（含空集）= 唯一权威。绝不用 ?? new Set() 或 manifest 成员关系补全。
  const verifiedPaths = opts.verifiedPaths;
  // 澄清问答/疑问点：数组 + 元素形状硬校验。渲染读 qa.q/qa.a——键名错会静默产出 undefined 页面
  //（2026-09-04 事故：模型传 {question,answer} 过闸，落库 9 条全 undefined），故必须锁确切键名。
  const clar = c['clarifications'];
  if (!Array.isArray(clar)) {
    errors.push('checklist.clarifications must be an array');
  } else {
    // 硬闸非空（2026-09-04：[] 合法过闸 → KB 页渲染「（无）」→ 澄清问答静默丢失）。
    // 恢复场景（restoreRef 旧页无澄清）走逃生口文案，不加代码分支。
    if (clar.length === 0) {
      errors.push('checklist.clarifications must be a non-empty array — record every clarification Q&A from this planning round. If this checklist genuinely had no clarification round (e.g. rebuilt from a legacy KB page via restoreRef), add one entry {"q": "本轮无澄清（恢复重建）", "a": "<来源页或原因>"}');
    }
    clar.forEach((el, i) => {
      const o = el as Record<string, unknown> | null;
      const ok =
        typeof o === 'object' && o !== null &&
        typeof o['q'] === 'string' && (o['q'] as string).trim().length > 0 &&
        typeof o['a'] === 'string' && (o['a'] as string).trim().length > 0;
      if (!ok) {
        const got = typeof o === 'object' && o !== null ? Object.keys(o).join(',') : JSON.stringify(el);
        errors.push(`checklist.clarifications[${i}] must be {"q": string, "a": string} with both non-empty (got keys: ${got}) — use keys "q" and "a", not "question"/"answer"`);
      }
      if (ok) {
        const hit = shorthandAnswerHit(o['a'] as string);
        if (hit) {
          errors.push(`checklist.clarifications[${i}].a contains forbidden shorthand "${hit}" — 每条问答必须含完整决策正文（字段名/接口路径/枚举值/组件名/位置规则），禁止指代不明缩写，展开写全`);
        }
        if (o['requirementConfirmation'] !== undefined && !validRequirementConfirmation(o['requirementConfirmation'])) {
          errors.push(`checklist.clarifications[${i}].requirementConfirmation must be {version:1,type:"requirement-confirmation",decision:"confirmed"|"rejected",requirementName:string}`);
        } else if (o['requirementConfirmation'] !== undefined) {
          // The typed confirmation is the authoritative requirement identity. q/a may
          // elaborate the decision but cannot establish, replace or contradict it.
          // A rejected decision conflicts with the confirmed-only creation flow.
          // Preserve explicit mixed confirmed/rejected records for the identity
          // conflict result; the creation entry rejects that match as a whole.
          if ((o['requirementConfirmation'] as RequirementConfirmation).decision !== 'confirmed'
            && !(clar as Array<Record<string, unknown>>).some(item =>
              (item['requirementConfirmation'] as RequirementConfirmation | undefined)?.decision === 'confirmed')) {
            errors.push(`checklist.clarifications[${i}].requirementConfirmation must confirm the requirement before /openspec creation`);
          }
        }
      }
      // 源码锚（可选）：存在则逐条校验形状 + 反查 manifest。引用未预取过的路径 = 无凭据引用，直接拒收。
      const ev = o?.['evidence'];
      if (ev !== undefined) {
        if (!Array.isArray(ev) || ev.length === 0) {
          errors.push(`checklist.clarifications[${i}].evidence must be a non-empty array when present — omit it when the decision has no source anchor`);
        } else {
          ev.forEach((raw, j) => {
            const e = raw as Record<string, unknown> | null;
            const path = typeof e?.['path'] === 'string' ? (e['path'] as string).trim() : '';
            if (!path) {
              errors.push(`checklist.clarifications[${i}].evidence[${j}] must be {"path": string, "lines"?: "12-28"} (got: ${JSON.stringify(raw)})`);
              return;
            }
            if (e?.['lines'] !== undefined && (typeof e['lines'] !== 'string' || !/^\d+(-\d+)?$/.test(e['lines'] as string))) {
              errors.push(`checklist.clarifications[${i}].evidence[${j}].lines must be "12" or "12-28" (got: ${JSON.stringify(e?.['lines'])})`);
            }
            if (verifiedPaths !== undefined && !verifiedPaths.has(path)) {
              errors.push(`checklist.clarifications[${i}].evidence[${j}].path "${path}" is not backed by server-verified evidence — have the research child investigate this fact and cite only paths the save boundary verified against the captured repository; never cite a path you did not read`);
            }
          });
        }
      }
    });
  }
  const dbs = c['doubts'];
  if (!Array.isArray(dbs)) {
    errors.push('checklist.doubts must be an array');
  } else {
    dbs.forEach((el, i) => {
      const o = el as Record<string, unknown> | null;
      const ok =
        typeof o === 'object' && o !== null &&
        typeof o['q'] === 'string' && (o['q'] as string).trim().length > 0 &&
        typeof o['resolved'] === 'boolean' &&
        (o['answer'] === undefined || typeof o['answer'] === 'string');
      if (!ok) {
        const got = typeof o === 'object' && o !== null ? Object.keys(o).join(',') : JSON.stringify(el);
        errors.push(`checklist.doubts[${i}] must be {"q": string, "resolved": boolean, "answer"?: string} (got keys: ${got}) — use keys "q", "resolved", "answer"`);
      }
    });
  }
  // 风险点（可选）：存在则硬校验三要素键名。渲染读 r.description/r.source/r.mitigation——键名错会静默产出 undefined 行
  const risks = c['risks'];
  if (risks !== undefined) {
    if (!Array.isArray(risks)) {
      errors.push('checklist.risks must be an array when present');
    } else {
      risks.forEach((el, i) => {
        const o = el as Record<string, unknown> | null;
        const ok =
          typeof o === 'object' && o !== null &&
          typeof o['description'] === 'string' && (o['description'] as string).trim().length > 0 &&
          typeof o['source'] === 'string' && (o['source'] as string).trim().length > 0 &&
          typeof o['mitigation'] === 'string' && (o['mitigation'] as string).trim().length > 0;
        if (!ok) {
          const got = typeof o === 'object' && o !== null ? Object.keys(o).join(',') : JSON.stringify(el);
          errors.push(`checklist.risks[${i}] must be {"description": string, "source": string, "mitigation": string} with all non-empty (got keys: ${got}) — use keys "description", "source", "mitigation"`);
        }
      });
    }
  }
  // 闸1：需求来源必挂。恢复重建旧页无来源时按错误文案中的逃生口录「无来源+原因」条目
  const sources = c['sources'];
  if (!Array.isArray(sources) || sources.length === 0) {
    errors.push('checklist.sources must be a non-empty array — record requirement source links (TAPD/Jira/其他). If genuinely no source exists, record exactly [{type:"其他", url:"", note:"无来源+原因"}]');
  } else {
    sources.forEach((el, i) => {
      const o = el as Record<string, unknown> | null;
      const typeOk = o !== null && typeof o === 'object' && (o['type'] === 'TAPD' || o['type'] === 'Jira' || o['type'] === '其他');
      const urlOk = typeof o?.['url'] === 'string';
      const noteOk = typeof o?.['note'] === 'string';
      if (!typeOk || !urlOk || !noteOk) {
        const got = typeof o === 'object' && o !== null ? Object.keys(o).join(',') : JSON.stringify(el);
        errors.push(`checklist.sources[${i}] must be {"type": "TAPD"|"Jira"|"其他", "url": string, "note": string} (got keys: ${got})`);
        return;
      }
      if ((o['url'] as string).trim() === '' && (o['note'] as string).trim() === '') {
        errors.push(`checklist.sources[${i}] url 为空（无来源）时 note 必须写明无来源原因`);
      }
    });
  }
  // 闸3：PRD 采集凭证。登记链接必须落到 collected（含摘要/页路径）或 blocked（含原因）；
  // 其余状态（含漏填）= 登记了却没采 → 拒收
  const prd = c['prdCollection'];
  if (!Array.isArray(prd)) {
    errors.push('checklist.prdCollection must be an array — register every PRD link the user provided (empty [] only when the user gave no PRD link)');
  } else {
    prd.forEach((el, i) => {
      const o = el as Record<string, unknown> | null;
      const urlOk = typeof o?.['url'] === 'string' && (o['url'] as string).trim().length > 0;
      const status = o?.['status'];
      if (typeof o !== 'object' || o === null || !urlOk) {
        errors.push(`checklist.prdCollection[${i}] must be an object with non-empty "url"`);
        return;
      }
      if (status !== 'collected' && status !== 'blocked') {
        errors.push(`checklist.prdCollection[${i}].status must be "collected" or "blocked" (got: ${JSON.stringify(status)}) — 链接已登记就必须完成采集或记录阻塞原因，禁止悬空`);
        return;
      }
      if (typeof o['summary'] !== 'string' || (o['summary'] as string).trim() === '') {
        errors.push(`checklist.prdCollection[${i}].summary must be a non-empty string（采了什么+关键信息+缺口）`);
      }
      if (status === 'blocked' && (typeof o['blockedReason'] !== 'string' || (o['blockedReason'] as string).trim() === '')) {
        errors.push(`checklist.prdCollection[${i}].blockedReason required when status="blocked"（登录态 | 缺技能 | 404 | 其他）`);
      }
    });
  }
  // 占位策略（可选）：存在则三要素非空
  const phs = c['placeholders'];
  if (phs !== undefined) {
    if (!Array.isArray(phs)) {
      errors.push('checklist.placeholders must be an array when present');
    } else {
      phs.forEach((el, i) => {
        const o = el as Record<string, unknown> | null;
        const ok = typeof o === 'object' && o !== null &&
          typeof o['target'] === 'string' && (o['target'] as string).trim() !== '' &&
          typeof o['value'] === 'string' &&
          typeof o['replace'] === 'string' && (o['replace'] as string).trim() !== '';
        if (!ok) {
          const got = typeof o === 'object' && o !== null ? Object.keys(o).join(',') : JSON.stringify(el);
          errors.push(`checklist.placeholders[${i}] must be {"target": string, "value": string, "replace": string} with target/replace non-empty (got keys: ${got})`);
        }
      });
    }
  }
  // greenfield（可选）：存在即须布尔。true=绿地（无 .git 全新项目），D 阶段建仓前置；false/缺省=既有仓库
  const gf = c['greenfield'];
  if (gf !== undefined && typeof gf !== 'boolean') {
    errors.push(`checklist.greenfield must be a boolean when present (got: ${JSON.stringify(gf)})`);
  }
  // targetBranch（可选）：非空须过分支白名单（拒 git 旗标注入），非法即拒收清单；空串/null=未声明
  const tb = c['targetBranch'];
  if (tb !== undefined && tb !== null && tb !== '') {
    if (typeof tb !== 'string' || !isSafeBranchName(tb.trim())) {
      errors.push(`checklist.targetBranch must match whitelist [A-Za-z0-9._/-] with no leading '-' when present (got: ${JSON.stringify(tb)}); empty string = not declared`);
    }
  }
  const executionMode = c['executionMode'];
  if (executionMode !== undefined && executionMode !== 'checkout' && executionMode !== 'in-repo-worktree') {
    errors.push(`checklist.executionMode must be checkout or in-repo-worktree when present (got: ${JSON.stringify(executionMode)})`);
  }
  const worktreeName = c['worktreeName'];
  if (worktreeName !== undefined && (typeof worktreeName !== 'string' || !/^[A-Za-z0-9._-]+$/.test(worktreeName.trim()))) {
    errors.push(`checklist.worktreeName must be a single safe directory name when present (got: ${JSON.stringify(worktreeName)})`);
  }
  const runnerScanRef = c['runnerScanRef'];
  if (runnerScanRef !== undefined) {
    const ref = runnerScanRef as Record<string, unknown> | null;
    if (typeof ref !== 'object' || ref === null || Array.isArray(ref) || Object.getPrototypeOf(ref) !== Object.prototype
      || Object.keys(ref).length !== 4 || !['path', 'sha256', 'mediaType', 'complete'].every(key => Object.hasOwn(ref, key))
      || typeof ref['path'] !== 'string' || !ref['path'].trim()
      || typeof ref['sha256'] !== 'string' || !/^[a-f0-9]{64}$/.test(ref['sha256'])
      || ref['mediaType'] !== 'application/json' || ref['complete'] !== true) {
      errors.push('checklist.runnerScanRef must be a complete JSON ArtifactRef from the injected ContractArtifactStore');
    }
  }
  const executionContract = c['executionContract'];
  if (executionContract !== undefined) {
    if (typeof executionContract !== 'object' || executionContract === null || Array.isArray(executionContract)
      || Object.keys(executionContract).length !== 3 || !Object.hasOwn(executionContract, 'version')
      || !Object.hasOwn(executionContract, 'policy') || !Object.hasOwn(executionContract, 'approvalRef')) {
      errors.push('checklist.executionContract must be {version: 2, policy: Versioned<PolicyBody>, approvalRef: string}');
    } else {
      const contract = executionContract as Record<string, unknown>;
      const policy = contract['policy'] as Record<string, unknown> | null;
      if (contract['version'] !== 2 || typeof contract['approvalRef'] !== 'string' || !(contract['approvalRef'] as string).trim()
        || typeof policy !== 'object' || policy === null || Array.isArray(policy)
        || Object.keys(policy).length !== 4 || !['ref', 'body', 'previous', 'sourceRefs'].every(key => Object.hasOwn(policy, key))) {
        errors.push('checklist.executionContract must contain a versioned policy and non-empty approvalRef');
      } else {
        const ref = policy['ref'] as Record<string, unknown> | null;
        const sourceRefs = policy['sourceRefs'];
        const candidate = validatePolicy(policy['body']);
        if (!candidate.ok || typeof ref !== 'object' || ref === null || Array.isArray(ref)
          || Object.keys(ref).length !== 3 || typeof ref['id'] !== 'string' || !ref['id'].trim()
          || !Number.isInteger(ref['revision']) || (ref['revision'] as number) < 1
          || typeof ref['digest'] !== 'string' || !/^[a-f0-9]{64}$/.test(ref['digest'])
          || policy['previous'] !== null
          || (candidate.ok && canonicalDigest(candidate.value) !== ref['digest'])
          || !Array.isArray(sourceRefs) || !sourceRefs.every(value => typeof value === 'string' && value.trim())
          || (Array.isArray(sourceRefs) && sourceRefs.length === 0)) {
          errors.push('checklist.executionContract policy or approval reference is malformed');
        }
      }
    }
  }
  // Legacy names are accepted only while reading saved records; new payloads must use the canonical field.
  if (opts.newSave && c['requiredMcp'] !== undefined) {
    errors.push('checklist.requiredMcp is a legacy field; rename it to checklist.hardMcpDependencies (omit or [] when none)');
  }
  for (const field of ['hardMcpDependencies', 'requiredMcp'] as const) {
    const servers = c[field];
    if (servers === undefined) continue;
    if (!Array.isArray(servers)) {
      errors.push(`checklist.${field} must be an array of supported MCP server names; omit or [] when none`);
      continue;
    }
    const seen = new Set<string>();
    servers.forEach((raw, index) => {
      if (typeof raw !== 'string' || !(MCP_SERVERS as readonly string[]).includes(raw)) {
        errors.push(`checklist.${field}[${index}] must be one of ${MCP_SERVERS.join('|')}; remove optional servers`);
      } else if (seen.has(raw)) {
        errors.push(`checklist.${field}[${index}] has duplicate server: ${raw}; list each hard dependency once`);
      } else {
        seen.add(raw);
      }
    });
  }
  const legacyMcp = c['requiredMcp'];
  const canonicalMcp = c['hardMcpDependencies'];
  if (Array.isArray(legacyMcp) && Array.isArray(canonicalMcp)
    && MCP_SERVERS.some((server) => legacyMcp.includes(server) !== canonicalMcp.includes(server))) {
    errors.push('checklist.hardMcpDependencies conflicts with legacy checklist.requiredMcp; reconcile the hard dependencies and retain only hardMcpDependencies');
  }
  // Missing plans remain readable for legacy records; new clarification saves require a valid disposition.
  if (c['tddPlan'] === undefined || c['tddPlan'] === null) {
    if (opts.newSave) errors.push('checklist.tddPlan is required: set version=1 and mode="tdd" with existingRunner/plan or docsOnly=true; use mode="unavailable" only with concrete reason and evidence');
  } else {
    const checked = validateTddPlan(c['tddPlan']);
    if (!checked.ok) errors.push(...checked.errors.map((e) => {
      const unknown = /^unknown field '([^']+)' in (\S+)/.exec(e);
      if (unknown) return `checklist.tddPlan.${unknown[2] === 'tddPlan' ? '' : unknown[2] + '.'}${unknown[1]}: ${e}; remove this field`;
      return (e.startsWith('tddPlan ') ? 'checklist.' + e : 'checklist.tddPlan.' + e);
    }));
  }
  // capabilities（可选）：旧清单兼容；存在即校验结构（澄清阶段冻结的三态快照）
  if (c['capabilities'] !== undefined && c['capabilities'] !== null) {
    errors.push(...validateCapabilitySnapshot(c['capabilities']).map((e) => 'checklist.' + e));
  }
  return errors;
}

/** 需求澄清清单页标题：与任务卡 title 同源同逻辑（buildChainTitle），保证 KB 可检索。 */
export function buildChecklistTitle(c: PlanningChecklist): string {
  return buildChainTitle(c.requirementName ?? null, '', c.spec.problem);
}

/** 需求澄清清单落库 body：标题【需求】+ 各段可读 markdown（非裸 JSON）。KB 与临时目录两分支共用。 */
export function formatChecklistBody(c: PlanningChecklist): string {
  const canonical = canonicalChecklistSnapshot(c);
  const { spec, manifest, clarifications, doubts } = canonical;
  const risks = c.risks ?? [];
  const lines: string[] = [`# ${buildChecklistTitle(c)}`,
    ...(canonical.status === 'draft' ? ['', '状态：未确认草稿。仅保存需求资料，尚未批准执行或创建任务。', ''] : []),
    '## Spec', ''];
  lines.push('### 问题描述 (problem)', spec.problem, '');
  lines.push('### 解决方案 (solution)', spec.solution, '');
  lines.push('### 用户故事 (user_stories)', ...spec.user_stories.map((u) => `- ${u}`), '');
  lines.push('### 实现决策 (impl_decisions)', ...spec.impl_decisions.map((d) => `- ${d}`), '');
  lines.push('### 测试计划 (testing)', spec.testing, '');
  lines.push('### 范围外 (out_of_scope)', spec.out_of_scope, '');
  lines.push('## Repo 事实 (manifest)', '');
  const { repo, files } = manifest;
  lines.push('- 本地路径: ' + repo.localPath);
  if (c.targetRepoPaths?.length) lines.push('- 目标仓库: ' + c.targetRepoPaths.map((p) => `\`${p}\``).join(' → '));
  if (repo.remoteUrl) lines.push('- 远端仓库: ' + repo.remoteUrl);
  if (repo.branch) lines.push('- 当前分支: ' + repo.branch);
  lines.push('- 未提交改动: ' + (repo.dirtyFiles.length ? repo.dirtyFiles.map((f) => `\`${f}\``).join(', ') : '无'));
  if (c.greenfield === true) lines.push('- greenfield: true（全新项目，D 阶段 git init 建仓前置）');
  lines.push('', '### 文件基线', '', '| 路径 | 期望 | 备注 |', '| --- | --- | --- |');
  for (const f of files) lines.push(`| ${f.path} | ${f.expected} | ${f.note ?? '-'} |`);
  lines.push('', '### 源码证据 (findings)', '');
  const findings = manifest.findings ?? [];
  if (findings.length === 0) {
    lines.push('（本轮未产生 findings）');
  } else {
    for (const f of findings) {
      lines.push(`- **问**: ${f.question}`, `  - 结论: ${f.conclusion}`);
      if (f.evidence.length === 0) lines.push('  - 依据: （仓库中未找到，见结论）');
      for (const e of f.evidence) lines.push(`  - 依据: \`${e.path}${e.lines ? ':' + e.lines : ''}\``);
    }
  }
  lines.push('## 需求来源', '');
  for (const s of c.sources) {
    lines.push(`- [${s.type}] ${s.url || '(无来源)'}${s.note ? ` — ${s.note}` : ''}`);
  }
  lines.push('');
  lines.push('', '## 澄清问答', '');
  clarifications.forEach((qa, i) => {
    lines.push(`### Q${i + 1}. ${qa.q}`, `- **A**: ${qa.a}`);
    for (const e of qa.evidence ?? []) lines.push(`- **依据**: \`${e.path}${e.lines ? ':' + e.lines : ''}\``);
    lines.push('');
  });
  if (clarifications.length === 0) lines.push('（无）', '');
  lines.push('## 风险点', '');
  if (risks.length === 0) {
    lines.push('（无）', '');
  } else {
    for (const r of risks) {
      lines.push(`- ${r.description}（来源: ${r.source}；缓解: ${r.mitigation}）`);
    }
    lines.push('');
  }
  lines.push('## 疑问点', '');
  for (const d of doubts) {
    lines.push(d.resolved ? `- [x] ${d.q}${d.answer ? ` — ${d.answer}` : ''}` : `- [ ] ${d.q}`);
  }
  if (doubts.length === 0) lines.push('（无）');
  lines.push('', '## PRD 采集记录', '');
  const prd = c.prdCollection ?? [];
  if (prd.length === 0) {
    lines.push('（用户未提供 PRD 链接）');
  } else {
    for (const p of prd) {
      lines.push(`- ${p.url} — ${p.status}${p.platform ? `（${p.platform}）` : ''}${p.degraded ? ' — degraded（截图超限或写入失败，已降级为文字描述）' : ''}`);
      lines.push(`  - 摘要: ${p.summary}`);
      if (p.status === 'blocked' && p.blockedReason) lines.push(`  - 阻塞原因: ${p.blockedReason}`);
      for (const pg of p.pages ?? []) lines.push(`  - 原文页: ${pg}`);
    }
  }
  lines.push('', '## 占位策略', '');
  const phs = c.placeholders ?? [];
  if (phs.length === 0) {
    lines.push('（无后端未就绪项）');
  } else {
    lines.push('| 占位对象 | 占位值 | 替换方式 |', '| --- | --- | --- |');
    for (const p of phs) lines.push(`| ${p.target} | ${p.value} | ${p.replace} |`);
  }
  const hardMcpDependencies = canonical.hardMcpDependencies ?? [];
  lines.push('', '## Hard MCP Dependencies', hardMcpDependencies.length ? hardMcpDependencies.join(', ') : '（无硬 MCP 依赖）');
  // 能力快照：澄清阶段冻结，降级/缺口随清单留痕
  if (canonical.capabilities) {
    lines.push('', formatCapabilitySnapshot(canonical.capabilities));
  }
  // TDD 计划：/openspec 人工批准后才进 SpecCard.tddPlan
  if (canonical.tddPlan) {
    lines.push('', formatTddPlanFull(canonical.tddPlan));
  }
  if (canonical.executionContract) {
    lines.push('', '## Execution Policy (v2)', '', `- policyRef=${canonical.executionContract.policy.ref.id}@${canonical.executionContract.policy.ref.revision}`, `- policyDigest=${canonical.executionContract.policy.ref.digest}`, `- approvalRef=${canonical.executionContract.approvalRef}`);
  }
  if (canonical.runnerScanRef) lines.push('', '## Runner Scan Artifact', '', `- ref=${canonical.runnerScanRef.path}`, `- digest=${canonical.runnerScanRef.sha256}`);
  // 机读段（2026-09-21 恢复流程矫正）：页正文是人读 markdown（有损），重启恢复若让 LLM 读页重建
  // 再回存 = 有损再创作 + 双重编码风险（销服一体清单 7 轮失败即发生在恢复场景）。页尾内嵌无损
  // JSON 单行段，/openspec: 路由2 直接提取灌内存建链，LLM 零参与；HTML 注释对人读零干扰。
  const machine = JSON.stringify({ ...canonical, targetBranch: canonical.targetBranch ?? null })
    .replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  lines.push('', `<!-- dsh-swarm:checklist-json ${machine} -->`);
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

const CHECKLIST_JSON_MARK = '<!-- dsh-swarm:checklist-json ';

/** 从清单页原文提取机读 PlanningChecklist（无损恢复路径）：无段/损坏/校验不过一律返回 null，
 *  由调用方回退 legacy LLM 重建流程。domain 纯函数，无副作用。 */
export function extractChecklistJson(pageMd: string): PlanningChecklist | null {
  return parseChecklistJson(pageMd).checklist;
}

/** Preserve machine payload validity separately from checkpoint matching so invalid saved data fails closed. */
export function parseChecklistJson(pageMd: string): { present: boolean; checklist: PlanningChecklist | null } {
  const start = pageMd.lastIndexOf(CHECKLIST_JSON_MARK);
  if (start < 0) return { present: false, checklist: null };
  const jsonStart = start + CHECKLIST_JSON_MARK.length;
  const end = pageMd.indexOf('-->', jsonStart);
  if (end < 0) return { present: true, checklist: null };
  let raw: unknown;
  try {
    raw = JSON.parse(pageMd.slice(jsonStart, end).trim());
  } catch {
    return { present: true, checklist: null };
  }
  if (validatePlanningChecklist(raw).length > 0) return { present: true, checklist: null };
  const { requiredMcp, ...canonical } = raw as Record<string, unknown>;
  return { present: true, checklist: {
    ...canonicalChecklistSnapshot({ ...canonical, ...(canonical['hardMcpDependencies'] !== undefined || requiredMcp !== undefined
      ? { hardMcpDependencies: canonical['hardMcpDependencies'] ?? requiredMcp } : {}) } as unknown as PlanningChecklist),
    targetBranch: canonical['targetBranch'] ?? null,
  } as unknown as PlanningChecklist };
}

/** PRD 链接域名路由：已知平台直接判定，其余返回 null 交 LLM 自判。 */
export function routePrdPlatform(url: string): string | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host === 'feishu.cn' || host.endsWith('.feishu.cn')) return 'feishu';
  if (host === 'doc.weixin.qq.com') return 'wecom';
  if (host === 'modao.cc' || host.endsWith('.modao.cc')) return 'modao';
  return null;
}

/** PRD 原文切片：优先按一级标题（# 开头）切章，单片超 maxBytes 按行硬切。
 *  默认 45KB/片（wiki 大文档拆页惯例，低于服务端 body 上限留余量）。 */
export function slicePrdMarkdown(md: string, maxBytes = 45_000): string[] {
  const chapters: string[] = [];
  let cur: string[] = [];
  for (const line of md.split('\n')) {
    if (/^#\s/.test(line) && cur.length > 0) {
      chapters.push(cur.join('\n'));
      cur = [line];
    } else {
      cur.push(line);
    }
  }
  if (cur.length > 0) chapters.push(cur.join('\n'));
  const parts: string[] = [];
  for (const ch of chapters) {
    if (Buffer.byteLength(ch, 'utf8') <= maxBytes) {
      parts.push(ch);
      continue;
    }
    let buf: string[] = [];
    let size = 0;
    for (const line of ch.split('\n')) {
      const lb = Buffer.byteLength(line + '\n', 'utf8');
      if (size + lb > maxBytes && buf.length > 0) {
        parts.push(buf.join('\n'));
        buf = [];
        size = 0;
      }
      buf.push(line);
      size += lb;
    }
    if (buf.length > 0) parts.push(buf.join('\n'));
  }
  return parts.length > 0 ? parts : [''];
}
