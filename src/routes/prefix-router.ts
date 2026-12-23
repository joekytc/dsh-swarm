import { KanbanService, buildChainTitle } from '../domain/kanban-service.js';
import { buildLearningBrief, resolveLearningChainId } from '../domain/memory.js';
import type { CapabilitySnapshot } from '../domain/capability.js';
import type { TddPlanPreflightResult } from '../services/tdd-plan-preflight.js';
import { canonicalDigest, type ContractArtifactStore } from '../domain/execution-contract.js';
import { checklistIdentityOf, collectPlanningSourceRefs, conflictingRequirementNames, parseChecklistIdentityAttachment, resolveChecklistDeliveryBranch, unresolvedPrdErrors, validateChecklistBranchAssembly, validatePlanningChecklist, validatePolicyCandidateForChecklist, type PlanningChecklist } from '../domain/planning-checklist.js';
import { formatApprovedRepoBlock, verifyPlanningPolicyApproval } from '../services/tdd-plan-confirmation.js';
import { requestV2ChainAcceptance, type V2AcceptanceUserQuestions } from '../services/v2-chain-acceptance.js';
import { isPathInside } from '../dispatcher/target-repo.js';
import { approvedRepoBindings, resolveApprovedRepoBindings } from '../domain/contract-policy.js';
import { approvedWorktreePath, bootstrapDeliveryWorktrees } from '../services/worktree-bootstrap.js';
import { matchesPlanningStart, planningDraftSnapshot, type PlanningStartProof } from '../services/planning-start-confirmation.js';
import type { PrefixRoutes } from '../config.js';
import {
  createV2AdmissionContext,
  decideV2Admission,
  type V2AcceptanceBinding,
  type V2AcceptanceRequestBinding,
  type V2AdmissionMode,
  type V2ReadinessBinding,
  type V2ReadinessRequest,
} from '../domain/execution-contract-version.js';

/** 防线D：/openspec: 建链后同步等待首张任务卡的最长时长与轮询间隔（fail-open：超时返回 pending，
 *  由链级看门狗接管）。可变对象供测试注入短值（vitest 文件级隔离）。 */
export const OPENSPEC_FIRST_CARD = { timeoutMs: 120_000, pollIntervalMs: 1_000 };

export interface PrefixRouteResult {
  kind: 'plan' | 'openspec' | 'learning' | 'send' | 'none';
  chainId?: string;
  specCardId?: string;
  rest: string;
  brief?: string;
  guidance?: string;
  error?: string;
  /** /openspec: 建链结果；false=被护栏拦截（reason 说明原因），未建任何链/卡。 */
  approved?: boolean;
  reason?: string;
  /** 防线D：建链后同步等待的首卡结果。{taskId,status}=V 已建卡；{pending:true}=等待超时（fail-open，看门狗接管）。 */
  firstCard?: { taskId: string; status: string } | { pending: true };
  /** 本次建链使用的冻结能力快照（与 Chain.capabilities 同源）。 */
  capability?: CapabilitySnapshot;
}

export function parsePrefix(message: string, cfg: PrefixRoutes): PrefixRouteResult {
  const trimmed = message.trim();
  if (trimmed.startsWith(cfg.plan)) return { kind: 'plan', rest: trimmed.slice(cfg.plan.length).trim() };
  if (trimmed.startsWith(cfg.openspec)) return { kind: 'openspec', rest: trimmed.slice(cfg.openspec.length).trim() };
  if (trimmed.startsWith(cfg.learning)) return { kind: 'learning', rest: trimmed.slice(cfg.learning.length).trim() };
  if (trimmed.startsWith(cfg.send)) return { kind: 'send', rest: trimmed.slice(cfg.send.length).trim() };
  return { kind: 'none', rest: trimmed };
}

/** v2：/plan: 零副作用——不建链/规格卡/任务卡，仅返回路由结果（workspaceDir/sessionId 由 main-session-tools 捕获）。 */
export async function handlePlanRoute(
  message: string,
  _service: KanbanService,
  cfg: PrefixRoutes,
  _ownerSessionId: string,
): Promise<PrefixRouteResult> {
  return parsePrefix(message, cfg);
}

const START_RECOVERY: Record<string, string> = {
  'capability-required': '请管理员核对清单要求的角色、工具和 MCP 依赖，恢复缺失能力，不要删减要求。',
  'confirmation-service-unavailable': '请管理员核对原审批存储和用户确认服务，待两者恢复后再启动。',
  'service-unavailable': '请管理员恢复用户审批服务。',
  'store-failed': '审批写入结果未知。先核对原存储中的回执和摘要，确认一致后恢复，不要重建审批。',
  'permission-denied': '由拥有审批权限的原会话用户核实身份，当前调用方停止。',
  'execution-contract-v2-closed': 'V2 准入关闭，请管理员核实准入状态；停止自动重试，禁止降级。',
  'planning-evidence-changed': '规划证据已变化，停止启动；回到 /plan 更新证据并重新请用户确认。',
  'saved-checklist-changed': '清单已变化，停止启动；请用户核对原引用与最新内容并重新确认。',
  'workspace-mismatch': '请返回批准清单的原仓库与工作区，核对路径。',
  'readback-unavailable': '确认前后页面读取中断。先检查原存储可读性，保留已有审批，不要重写清单。',
  'write-uncertain': '写入结果未知。先核实原知识库和清单状态；不要覆盖或重复提交审批。',
  'artifact-unavailable': '检查原实例的审批存储和读取权限，恢复原审批工件，不要手工补造。',
  'session-mismatch': '审批属于另一会话。请回到批准这份清单的原会话；不要在当前会话重放。',
  'ref-mismatch': '清单引用与审批不符。找回保存时的原始引用，不要转换本地与远端路径。',
  'checkpoint-mismatch': '回读内容与审批不符。核对清单版本、各仓目标分支和基线；不要手改审批字段。',
  'planning-branch-changed': '只读核对各仓当前分支和已批准基线。不要自行切换分支或清理工作区。',
  'planning-baseline-review-required': '逐仓核对基线提交。基线已变更时重新澄清并由用户确认。',
  'planning-dirty-state-changed': '逐仓核对未提交路径，保留用户改动。不要自动清理或重置仓库。',
  'planning-start-stale': '确认期间清单、权限或仓库状态已变化。重新核对当前事实和用户意图。',
  'scan-invalid': '核对原扫描证据和基线。证据过期时重新预检并提交用户确认。',
  'policy-invalid': '核对执行策略和审批回执，恢复原始匹配记录。',
  'moves-invalid': '核对已确认的工作树迁移计划。不要自行移动目录。',
  'artifact-invalid': '审批工件不完整或摘要不符。恢复可信原件，禁止修改摘要。',
  'verification-failed': '核对原始清单与审批工件，保留现场并报告校验失败。',
};

function startGuidance(ref: string, result: { reason: string; failure?: string }, fallback: string): string {
  const code = result.failure ?? result.reason;
  if (!Object.hasOwn(START_RECOVERY, code)) return fallback;
  if (['permission-denied', 'execution-contract-v2-closed', 'planning-evidence-changed', 'saved-checklist-changed'].includes(code)) {
    return '[' + code + '] ' + START_RECOVERY[code];
  }
  const retry = code === 'ref-mismatch' ? '只使用原始 restoreRef。'
    : '原会话、工作区及批准内容一致后，仅重试一次 kanban_route ' + JSON.stringify({ intent: 'openspec', restoreRef: ref, message: '开工' }) + '。';
  const local = ref.startsWith('wiki/queries/checklists/') ? '本地清单直接传 restoreRef，不走远端 wiki_read 或 planning_memory_recall。' : '';
  return '[' + code + '] ' + START_RECOVERY[code] + local + retry
    + '条件未恢复或再次失败就停止并报告原因。若内容确需变更，回到 /plan 重新保存并请用户确认。';
}

export interface OpenspecPlanningInput {
  workspaceDir: string | null;
  checklist: PlanningChecklist;
  checklistRef: string; // KB page path 或临时目录路径（checklist 完整资料落点）
  /** /plan: rest 原始需求描述；null=无 /plan: 捕获（回退 checklist.problem 首句/未命名需求）。 */
  requirementName?: string | null;
}

/** 建链依赖（可注入，测试不真探测）。能力快照只从清单读取，/openspec 不探测。 */
export interface OpenspecRouteDeps {
  confirmDraft?: (planning: OpenspecPlanningInput, renew?: boolean) => Promise<{ ok: true; checklist: PlanningChecklist; proof: PlanningStartProof } | { ok: false; reason: string; failure?: string }>;
  restoreStart?: (planning: OpenspecPlanningInput) => Promise<PlanningStartProof | { failure: string } | null>;
  validateStart?: (planning: OpenspecPlanningInput, proof: PlanningStartProof) => Promise<boolean>;
  /** TDD 计划基线解析（只读 git）；缺省用 kanban-provider 的实现，测试可注入。 */
  resolveBaseline?: (repoDir: string, ref: string | null) => Promise<{ ref: string; sha: string } | null>;
  /** 澄清期 TDD 预检；生产注入，测试可隔离。 */
  preflightTddPlan?: (repoDir: string, ref: string | null, plan: unknown, baseline?: { ref: string; sha: string } | null) => Promise<TddPlanPreflightResult>;
  /** Injected interface only; missing or unverifiable receipts block before chain creation. */
  contractArtifactStore?: ContractArtifactStore;
  /** Real top-level user confirmation seam for the exact acceptance chain request. */
  userQuestions?: V2AcceptanceUserQuestions;
  execution?: { agent?: unknown; signal?: AbortSignal };
  v2Admission?: {
    mode: V2AdmissionMode;
    resolveReadiness?: (request: V2ReadinessRequest) => Promise<V2ReadinessBinding | null>;
  };
  /** Narrow fault injection for the pre-write branch assembly check. Production omits it. */
  assembleTargetBranch?: (checklist: PlanningChecklist) => string | null;
}

const checklistIdentityAttachment = (planning: OpenspecPlanningInput) => {
  const identity = checklistIdentityOf(planning.checklistRef, planning.checklist);
  if (!identity) throw new Error('checklist identity requires a repository slug');
  return { identity, attachment: { name: 'checklist-identity', kind: 'other' as const, ref: JSON.stringify(identity) } };
};

/** Generic validation is the final checklist gate after branch-specific business checks. */
function rejectInvalidChecklist(planning: OpenspecPlanningInput, rest: string): PrefixRouteResult | null {
  const checklistErrors = validatePlanningChecklist(planning.checklist);
  if (checklistErrors.length > 0) {
    return {
      kind: 'openspec', approved: false, reason: 'checklist-invalid', rest,
      guidance: [
        '## 建链被拦截：需求澄清清单非法（checklist-invalid）',
        ...checklistErrors.map(error => '- ' + error),
        '未创建链、规格卡或任务。请从 /plan: 重新保存合法清单后再发送 /openspec: 确认。',
      ].join('\n'),
    };
  }
  return null;
}

/**
 * 需求身份确认冲突闸（共享写前闸）。
 *
 * 同一需求同时被 confirmed 与 rejected 时，任何入口都不得建链。此前只有
 * KB 恢复路径做这项判定，内存恢复与直接入口绕过了它，于是同一份冲突清单
 * 能从内存和直接入口各建出 1 条链 + 7 个事件。
 *
 * 放在写前闸里（而不是各入口各判一次）才能保证三个入口口径一致 —— 一条
 * 规则一个源。
 */
function rejectChecklistConfirmationConflict(
  planning: OpenspecPlanningInput,
  rest: string,
): PrefixRouteResult | null {
  const conflicts = conflictingRequirementNames(planning.checklist);
  if (conflicts.length === 0) return null;
  const identity = checklistIdentityOf(planning.checklistRef, planning.checklist);
  const digest = identity?.digest ?? canonicalDigest(planning.checklist);
  return {
    kind: 'openspec', approved: false, reason: 'checklist-confirmation-conflict', rest,
    guidance: [
      '## 建链被拦截：需求身份确认记录自相矛盾（checklist-confirmation-conflict）',
      ...conflicts.map(name => `- 需求「${name}」同时存在 confirmed 与 rejected 的类型化确认记录`),
      `清单 ref: ${planning.checklistRef}`,
      `清单 digest: ${digest}`,
      '未创建链、规格卡或任务。请让用户澄清该需求的最终确认结论，并删除矛盾的那条记录后重新保存清单。',
    ].join('\n'),
  };
}

function rejectChecklistBranchAssembly(planning: OpenspecPlanningInput, assembled: string | null, rest: string): PrefixRouteResult | null {
  const errors = validateChecklistBranchAssembly(planning.checklist, assembled);
  if (errors.length === 0) return null;
  const identity = checklistIdentityOf(planning.checklistRef, planning.checklist);
  const digest = identity?.digest ?? canonicalDigest(planning.checklist);
  return {
    kind: 'openspec', approved: false, reason: 'checklist-assembly-invalid', rest,
    guidance: [
      '## 建链被拦截：清单分支装配丢失或不一致（checklist-assembly-invalid）',
      ...errors.map(error => '- ' + error),
      `清单 ref: ${planning.checklistRef}`,
      `清单 digest: ${digest}`,
      '未创建链、规格卡或任务。请修复清单装配后重新发送建链命令；禁止以 null 或另一分支继续。',
    ].join('\n'),
  };
}



/** v2：/openspec: 建链——从清单机械映射规格卡六段 → 挂 file-prefetch(仓库 localPath)+kb(清单页) → 批准 → executing。 */
export async function handleOpenspecRoute(
  message: string,
  service: KanbanService,
  cfg: PrefixRoutes,
  planning: OpenspecPlanningInput,
  ownerSessionId: string,
  deps: OpenspecRouteDeps = {},
): Promise<PrefixRouteResult> {
  const parsed = parsePrefix(message, cfg);
  if (parsed.kind !== 'openspec') return parsed;
  const initialPrdErrors = unresolvedPrdErrors(planning.checklist);
  if (initialPrdErrors.length) return { kind: 'openspec', approved: false, reason: 'checklist-invalid', rest: parsed.rest,
    guidance: `需求澄清清单存在未解决资料：${initialPrdErrors.join('; ')}。补齐后重新保存，未创建链、规格卡或任务。` };
  let startApproval: PlanningStartProof | undefined;
  const fromDraft = planning.checklist.status === 'draft' || (planning.checklist.policyCandidate && !planning.checklist.executionContract);
  if (fromDraft) {
    if (!deps.confirmDraft) return {
      kind: 'openspec', approved: false, reason: 'checklist-awaiting-confirmation', rest: parsed.rest,
      guidance: '需求清单草稿已保存，确认服务不可用；未创建链、规格卡或任务。停止重试，等待管理员恢复审批服务后由原会话用户重新确认。',
    };
    const confirmed = await deps.confirmDraft(planning);
    if (!confirmed.ok) return { kind: 'openspec', approved: false, reason: confirmed.reason, rest: parsed.rest,
      guidance: startGuidance(planning.checklistRef, confirmed, '本次确认未完成；停止自动重试，等待用户核对后再启动。') };
    planning = { ...planning, checklist: confirmed.checklist };
    startApproval = confirmed.proof;
  } else if (planning.checklist.startApprovalRef) {
    const restored = await deps.restoreStart?.(planning);
    if (!restored || 'failure' in restored) return { kind: 'openspec', approved: false, reason: 'start-approval-invalid', rest: parsed.rest,
      guidance: startGuidance(planning.checklistRef, { reason: restored?.failure ?? 'artifact-unavailable' }, '核对原始审批后再启动。') };
    startApproval = restored;
  }
  const prdErrors = unresolvedPrdErrors(planning.checklist);
  if (prdErrors.length > 0) return {
    kind: 'openspec', approved: false, reason: 'checklist-invalid', rest: parsed.rest,
    guidance: `需求澄清清单存在未解决资料：${prdErrors.join('; ')}。补齐后重新保存，未创建链、规格卡或任务。`,
  };
  const admissionMode = deps.v2Admission?.mode ?? 'closed';
  if (!planning.checklist.executionContract) {
    return {
      kind: 'openspec', approved: false, reason: 'execution-contract-v2-required', rest: parsed.rest,
      guidance: [
        `当前 contracts.v2Admission=${admissionMode}，但澄清清单缺少已批准并可回读的 executionContract。`,
        '本次没有创建链、规格卡或任务；请补齐有明确来源的 policyCandidate，经用户批准并保存回读后，再重新发起。',
      ].join('\n'),
    };
  }
  {
    const repoDir = planning.checklist.manifest.repo.localPath;
    const consistencyErrors = validatePolicyCandidateForChecklist(
      planning.checklist.executionContract.policy.body, planning.checklist, repoDir,
    );
    if (consistencyErrors.length > 0) {
      return {
        kind: 'openspec', approved: false, reason: 'policy-approval-invalid', rest: parsed.rest,
        guidance: `建链被拦截：已批准策略与保存清单来源冲突：${consistencyErrors.join('; ')}。未创建链或规格卡。`,
      };
    }
    const verified = await verifyPlanningPolicyApproval(
      deps.contractArtifactStore,
      planning.checklist.executionContract,
      { sessionId: ownerSessionId, repoDir },
      new Set(collectPlanningSourceRefs(planning.checklist)),
      planning.checklist.runnerScanRef ? {
        ref: planning.checklist.runnerScanRef,
        context: {
          repoDir,
          targetBranch: planning.checklist.executionContract.policy.body.repo.targetBranch,
          baselineSha: planning.checklist.executionContract.policy.body.repo.baselineSha,
        },
      } : undefined,
      0,
      startApproval ? planningDraftSnapshot(planning.checklist) : planning.checklist,
    );
    if (!verified.ok) {
      return {
        kind: 'openspec', approved: false, reason: `policy-approval-${verified.reason}`,
        rest: parsed.rest,
        guidance: '建链被拦截：执行策略批准收据无法从当前 planning scope 的注入 ArtifactStore 核验；未创建链或规格卡。请恢复同一持久 Store 并重新加载已保存清单。',
      };
    }
    if (verified.receipt.source === 'userMessage' && !verified.deltaDigest) {
      return {
        kind: 'openspec', approved: false, reason: 'policy-approval-delta-missing', rest: parsed.rest,
        guidance: '建链被拦截：聊天确认缺少有效策略变化摘要；未创建链或规格卡。请重新核验本次策略确认记录。',
      };
    }
    if (!planning.workspaceDir || !isPathInside(repoDir, planning.workspaceDir)) {
      return {
        kind: 'openspec', approved: false, reason: 'workspace-mismatch', rest: parsed.rest,
        guidance: '建链被拦截：当前工作区与已批准策略的仓库不一致；未创建链或规格卡。',
      };
    }
    const mode = admissionMode;
    if ((mode === 'acceptance' || startApproval) && deps.contractArtifactStore && !service.hasContractArtifactStore()) {
      service.setContractArtifactStore(deps.contractArtifactStore);
    }
    const policyDigest = verified.policy.ref.digest;
    const approvalDigest = canonicalDigest(verified.receipt);
    const artifactIdentity = canonicalDigest({
      approvalRef: planning.checklist.executionContract.approvalRef,
      policyRef: verified.policy.ref,
    });
    if (verified.receipt.context.kind !== 'planning') {
      return {
        kind: 'openspec', approved: false, reason: 'policy-approval-invalid', rest: parsed.rest,
        guidance: '建链被拦截：执行策略批准回执不是 planning 上下文；未创建链或规格卡。',
      };
    }
    const assembledTargetBranch = deps.assembleTargetBranch
      ? deps.assembleTargetBranch(planning.checklist)
      : resolveChecklistDeliveryBranch(planning.checklist);
    const assemblyFailure = rejectChecklistBranchAssembly(planning, assembledTargetBranch, parsed.rest);
    if (assemblyFailure) return assemblyFailure;
    const conflictFailure = rejectChecklistConfirmationConflict(planning, parsed.rest);
    if (conflictFailure) return conflictFailure;
    const checklistFailure = rejectInvalidChecklist(planning, parsed.rest);
    if (checklistFailure) return checklistFailure;
    const identityRecord = checklistIdentityAttachment(planning);
    const checklistIdentity = { ref: planning.checklistRef, digest: identityRecord.identity.digest };
    const acceptanceRequest: V2AcceptanceRequestBinding = {
      sessionId: ownerSessionId,
      repoDir: verified.receipt.context.repoDir,
      workspaceDir: planning.workspaceDir,
      checklistIdentity,
      requestText: startApproval ? `planning-start:${startApproval.checklistDigest}` : parsed.rest,
      policyRef: verified.policy.ref,
      policyDigest,
      approvalDigest,
      artifactIdentity,
    };
    let acceptance: V2AcceptanceBinding | null = null;
    if (mode === 'acceptance') {
      const requested = await requestV2ChainAcceptance({
        journal: service,
        artifactStore: deps.contractArtifactStore,
        userQuestions: deps.userQuestions,
        binding: acceptanceRequest,
        repositoryDetails: formatApprovedRepoBlock(verified.policy.body, planning.checklist),
        execution: deps.execution,
        startApproval,
      });
      if (!requested.ok) {
        if (requested.reason === 'start-approval-expired' && deps.confirmDraft) {
          const renewed = await deps.confirmDraft(planning, true);
          if (renewed.ok) return handleOpenspecRoute(message, service, cfg,
            { ...planning, checklist: renewed.checklist }, ownerSessionId, { ...deps, confirmDraft: undefined });
          return { kind: 'openspec', approved: false, reason: renewed.reason, rest: parsed.rest,
            guidance: startGuidance(planning.checklistRef, renewed, '启动确认已过期，本次重新确认未完成；停止重试并等待用户确认。') };
        }
        return {
          kind: 'openspec', approved: false, reason: `v2-acceptance-${requested.reason}`, rest: parsed.rest,
          guidance: '建链被拦截：主会话尚未为这一条精确验收请求提供可回读的独立批准收据；没有创建链、规格卡或任务，也没有降级为 v1。停止自动重试。'
          + (['cancelled', 'declined', 'custom', 'timeout', 'invalid-answer'].includes(requested.reason)
            ? '等待用户明确重新发起，不代答。' : '请管理员核对原审批服务、日志和工件存储；先对账，恢复原记录并确认请求一致后由原主会话用户处理。'),
        };
      }
      acceptance = requested.binding;
    }
    const now = Date.now();
    let readiness: V2ReadinessBinding | null = null;
    if (mode === 'open' && deps.v2Admission?.resolveReadiness) {
      const request: V2ReadinessRequest = {
        ownerSessionId,
        repoDir,
        policyDigest,
        approvalDigest,
        artifactIdentity,
        requestedAt: now,
      };
      // The provider is read-only. Bound each attempt and fail closed on errors or missing facts.
      for (let attempt = 0; attempt < 2 && readiness === null; attempt++) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 2_000); });
          readiness = await Promise.race([deps.v2Admission.resolveReadiness(request), timeout]);
        } catch {
          readiness = null;
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
    }
    if (deps.execution?.signal?.aborted) {
      return {
        kind: 'openspec', approved: false, reason: 'v2-acceptance-cancelled', rest: parsed.rest,
        guidance: '本次建链请求已取消；没有创建链、规格卡或任务。停止重试，等待用户明确重新发起。',
      };
    }
    const v2Admission = createV2AdmissionContext({
      mode,
      ownerSessionId,
      acceptance,
      readiness,
      expectedRepoDir: repoDir,
      expectedPolicyDigest: policyDigest,
      expectedPolicyRefDigest: canonicalDigest(verified.policy.ref),
      expectedApprovalDigest: approvalDigest,
      expectedArtifactIdentity: artifactIdentity,
      expectedChecklistIdentityDigest: canonicalDigest(checklistIdentity),
      expectedAcceptanceRequestId: acceptance?.requestId ?? null,
    });
    const existingAcceptedChain = acceptance ? service.findV2AcceptanceChain(acceptance) : null;
    const existingOpenChain = mode === 'open' && startApproval ? service.findPlanningApprovalChain(verified.receipt) : null;
    if (startApproval && !existingAcceptedChain && !existingOpenChain && deps.validateStart && !(await deps.validateStart(planning, startApproval))) {
      const renewed = !fromDraft && !deps.execution?.signal?.aborted ? await deps.confirmDraft?.(planning, true) : undefined;
      if (renewed?.ok) return handleOpenspecRoute(message, service, cfg,
        { ...planning, checklist: renewed.checklist }, ownerSessionId, { ...deps, confirmDraft: undefined });
      return { kind: 'openspec', approved: false, reason: renewed?.reason ?? 'planning-start-stale', rest: parsed.rest,
        guidance: startGuidance(planning.checklistRef, renewed ?? { reason: 'planning-start-stale' }, '请核对清单、基线或权限后重新确认。') };
    }
    if (acceptance && existingAcceptedChain?.specCardId) {
      const persistedCard = service.snapshotSync().specCards.get(existingAcceptedChain.specCardId);
      if (persistedCard?.status === 'approved') {
        const identity = parseChecklistIdentityAttachment(persistedCard.attachments);
        if (!identity.ok) throw new Error(identity.errors.join('; '));
      }
    }
    const admission = existingAcceptedChain
      ? { ok: true as const, mode: 'acceptance' as const }
      : decideV2Admission(v2Admission, now);
    if (!admission.ok) {
      return {
        kind: 'openspec', approved: false, reason: admission.code, rest: parsed.rest,
        guidance: '执行策略与批准收据匹配，但新建 v2 链未通过当前准入/就绪检查；没有创建链、规格卡或任务，也没有降级为 v1。请管理员核对 V2 准入模式、审批与就绪依赖；停止重试，待就绪证据恢复后由原主会话用户重新发起。',
      };
    }
    const uncertainStart = (error: unknown, chainId?: string) => new Error(
      (error instanceof Error ? error.message : String(error)) + '；开链写入结果未知，先由原主会话用户核对看板、审批与工作树，'
      + (chainId ? '用 kanban_chain 核对链 ' + chainId + ' 的规格卡与任务。' : '找到链 ID 后用 kanban_chain 核对规格卡与任务，任务列表为空不代表未建链。')
      + '已生效就沿用原链；部分写入或结果不明时停止并交管理员核查。仅确认未写入且原审批有效后才用原清单重试一次。',
      { cause: error },
    );
    class WorktreeBootstrapError extends Error {}
    let chain: Awaited<ReturnType<KanbanService['createChain']>>;
    try {
      chain = await service.createChain({
        title: buildChainTitle(planning.checklist.requirementName ?? planning.requirementName ?? null, parsed.rest, planning.checklist.spec.problem),
        ownerSessionId,
        workspaceDir: planning.workspaceDir,
        checklistContractVersion: 1,
        capabilities: planning.checklist.capabilities,
        v2Admission,
        approvedPolicy: verified.receipt.source === 'userMessage' ? {
          policy: verified.policy,
          approval: verified.receipt,
          approvalRef: planning.checklist.executionContract.approvalRef,
          artifactIdentity,
          deltaDigest: verified.deltaDigest!,
        } : {
          policy: verified.policy,
          approval: verified.receipt,
          approvalRef: planning.checklist.executionContract.approvalRef,
          artifactIdentity,
        },
        signal: deps.execution?.signal,
        beforeCreate: async () => {
          try {
            const bindings = approvedRepoBindings(verified.policy.body);
            const moves = startApproval?.worktreeMoves ?? {};
            if (startApproval?.worktreeMoves && !matchesPlanningStart(startApproval, acceptanceRequest)) {
              throw new Error('Workspace changed since approval. Reopen the original workspace and retry.');
            }
            const state = service.snapshotSync();
            for (const other of state.chains.values()) {
              if (other.status === 'aborted' || other.status === 'completed') continue;
              for (const binding of bindings) {
                const destination = approvedWorktreePath(binding);
                if (!destination) continue;
                const paths = [destination, moves[binding.repoDir]].filter((path): path is string => !!path);
                const overlaps = (reserved: string) => paths.some(path => isPathInside(path, reserved) || isPathInside(reserved, path));
                const occupied = resolveApprovedRepoBindings(state, other.id).some(repo =>
                  (repo.repoDir === binding.repoDir && repo.targetBranch === binding.targetBranch)
                  || overlaps(approvedWorktreePath(repo) ?? repo.repoDir));
                if (occupied || [...state.runtime.deliveryAnchors.values()].some(anchors =>
                  anchors.some(anchor => anchor.chainId === other.id && overlaps(anchor.worktreeDir)))) {
                  throw new Error(`工作树或分支已由链 ${other.id} 占用，请先处理该链或选择其他分支和目录。`);
                }
              }
            }
            await bootstrapDeliveryWorktrees(bindings, planning.workspaceDir!, deps.execution?.signal, moves);
          } catch (error) {
            throw new WorktreeBootstrapError(error instanceof Error ? error.message : String(error));
          }
        },
      }, 'human');
    } catch (error) {
      if (!(error instanceof WorktreeBootstrapError)) throw uncertainStart(error);
      return { kind: 'openspec', approved: false, reason: 'worktree-bootstrap-failed', rest: parsed.rest,
        guidance: `工作树创建或核验失败：${error.message}；未创建链或规格卡。已建工作树保留。请在对应仓库执行 git worktree list，核对路径和分支，消除冲突后用原清单重试。` };
    }
    try {
      const priorState = service.snapshotSync();
      const priorChain = priorState.chains.get(chain.id) ?? chain;
      const priorCard = priorChain.specCardId ? priorState.specCards.get(priorChain.specCardId) : undefined;
      const cardWriteKey = acceptance?.requestId ?? (startApproval && mode === 'open' ? `planning:${approvalDigest}` : undefined);
      if (cardWriteKey && priorCard?.status === 'approved') {
        const identity = parseChecklistIdentityAttachment(priorCard.attachments);
        if (!identity.ok) throw new Error(identity.errors.join('; '));
        const task = priorChain.rootTaskId ? priorState.tasks.get(priorChain.rootTaskId) : undefined;
        return {
          kind: 'openspec', chainId: chain.id, specCardId: priorCard.id, rest: parsed.rest,
          firstCard: task ? { taskId: task.id, status: task.status } : { pending: true },
          capability: planning.checklist.capabilities,
        };
      }
      const card = await service.createSpecCard(
        chain.id, planning.checklist.spec, 'human', assembledTargetBranch,
        planning.checklist.tddPlan, verified.policy.body.repo.baselineSha && assembledTargetBranch
          ? { ref: verified.policy.body.repo.baseBranch ?? assembledTargetBranch, sha: verified.policy.body.repo.baselineSha } : null, cardWriteKey,
        planning.checklist.greenfield === true,
      );
      const approvedRepos = approvedRepoBindings(verified.policy.body);
      for (const [index, repo] of approvedRepos.entries()) {
        await service.addSpecCardAttachment(card.id, {
          name: index === 0 ? '需求澄清清单(仓库事实)' : `需求澄清清单(仓库事实 #${index + 1})`,
          kind: 'file-prefetch',
          ref: index === 0 ? planning.checklist.manifest.repo.localPath : repo.repoDir,
        }, 'v', cardWriteKey);
      }
      await service.addSpecCardAttachment(card.id, { name: '需求澄清清单(完整资料)', kind: 'kb', ref: planning.checklistRef }, 'v', cardWriteKey);
      await service.addSpecCardAttachment(card.id, identityRecord.attachment, 'v', cardWriteKey);
      if (startApproval && planning.checklist.startApprovalRef) {
        await service.addSpecCardAttachment(card.id, {
          name: 'approved-planning-checklist', kind: 'other', ref: JSON.stringify(planning.checklist.startApprovalRef),
        }, 'v', cardWriteKey);
      }
      await service.approveSpecCard(card.id, 'human', cardWriteKey);
      const firstCard = await waitFirstCard(service, chain.id);
      return {
        kind: 'openspec', chainId: chain.id, specCardId: card.id, rest: parsed.rest,
        firstCard, capability: planning.checklist.capabilities,
      };
    } catch (error) {
      throw uncertainStart(error, chain.id);
    }
  }
}

/** 防线D：轮询看板等首张任务卡（任意 assignee/mode，V 首轮建 p 卡）。成功即返；
 *  超时 fail-open 返回 {pending:true}——不挂死工具调用，失败面由链级看门狗兜底。 */
async function waitFirstCard(
  service: KanbanService,
  chainId: string,
): Promise<PrefixRouteResult['firstCard']> {
  const deadline = Date.now() + OPENSPEC_FIRST_CARD.timeoutMs;
  for (;;) {
    const state = await service.snapshot();
    const t = [...state.tasks.values()].filter((x) => x.chainId === chainId).at(-1);
    if (t) return { taskId: t.id, status: t.status };
    if (Date.now() >= deadline) return { pending: true };
    await new Promise((r) => setTimeout(r, Math.min(OPENSPEC_FIRST_CARD.pollIntervalMs, Math.max(1, deadline - Date.now()))));
  }
}

/** /learning 零副作用引导文案：命令串从 config 派生，歧义/未找到时注入主 agent。
 *  五类准入判据（0.3.1）：A 犯错教训 / B 可复用模式 / C 环境陷阱 / D 协作契约 / E 效率模式，
 *  全不满足 → 「无新经验」；样式/文案/字段名等一次性平凡变更明确排除。 */
export function buildLearningGuidance(routes: PrefixRoutes): string {
  return [
    '## 经验蒸馏指令（' + routes.learning + '）',
    '消化上方「链上下文 + 机械信号证据包」，逐条对照以下准入判据，只沉淀满足其一的经验；全部不满足 → 明确回复「无新经验」，禁止硬凑。',
    'A【犯错教训】链上 阻塞/返工/评审失败/审计警告 累计 ≥2 次（见信号统计）：lesson 写根因 + 下次如何避免，并引用证据包中的具体信号（哪张卡/哪个环节）。tags 加 mistake。',
    'B【可复用模式】同类动作/流程/逻辑重复出现 ≥2 次：lesson 列出重复出现的具体步骤或行为模式，达到照着做就能复现的可复制程度。tags 加 reusable。',
    'C【环境陷阱】环境/工具的客观事实坑（配置语法/依赖版本/构建链路/生效条件）踩 1 次即可沉淀：lesson 写触发条件 + 正确做法，evidence 附报错原文/diff/命令输出等机械痕迹。tags 加 env-trap。',
    'D【协作契约】用户反复确认的流程偏好与验收口径（≥2 次明确表达或被执行）：lesson 写成可执行规则（何时、做什么、算完成）。tags 加 collab-contract。',
    'E【效率模式】实测省轮次/省时间的动作序列：必须给量化依据（省几轮/避免几次返工/少多少排查），无量化不沉淀。tags 加 efficiency。',
    '排除：样式/文案/字段名等一次性平凡变更不构成经验（除非引发 A 类信号）；只出现 1 次且无失败信号、又不满足 C/E 类证据要求的观察不沉淀。',
    '每条 LearningEntry：title 一句话≤80 字符；evidence 必须填本链 chain id；tags 按上述类别标记。调 planning_learning_save 入库。',
    'scope=chain 存需求级 projects/<repoSlug>/<chainId>/learnings/；仓库通用经验用 scope=project（projects/<repoSlug>/learnings/，repoSlug 由已批准的主仓库派生）。',
  ].join('\n');
}

/** v2：/learning 零副作用——不建链建卡，仅机械提取证据包供主 agent 蒸馏。歧义返回候选列表，链不存在返回错误文本（不 throw）。 */
export async function handleLearningRoute(
  message: string,
  service: KanbanService,
  cfg: PrefixRoutes,
  _ownerSessionId: string,
): Promise<PrefixRouteResult> {
  const parsed = parsePrefix(message, cfg);
  if (parsed.kind !== 'learning') return parsed;
  const state = await service.snapshot();
  const resolved = resolveLearningChainId(state, parsed.rest);
  if (resolved === null) {
    return { kind: 'learning', rest: parsed.rest, error: 'chain-not-found', guidance: `未找到可蒸馏经验的链。可用 ${cfg.learning} <chainId> 指定，或先经 ${cfg.plan}${cfg.openspec} 建立链路。` };
  }
  if ('candidates' in resolved) {
    const list = resolved.candidates.map((c) => `- ${c.chainId} ${c.title}`).join('\n');
    return { kind: 'learning', rest: parsed.rest, error: 'chain-ambiguous', guidance: `匹配到多条链，请用 ${cfg.learning} <chainId> 精确指定：\n${list}` };
  }
  const brief = buildLearningBrief(state, resolved.chainId);
  return { kind: 'learning', chainId: resolved.chainId, rest: parsed.rest, brief, guidance: buildLearningGuidance(cfg) };
}
