import { KanbanService, buildChainTitle } from '../domain/kanban-service.js';
import { buildLearningBrief, resolveLearningChainId } from '../domain/memory.js';
import { isCapabilitySnapshotBlocked, capabilityGaps, MCP_SERVERS, type CapabilitySnapshot } from '../domain/capability.js';
import { resolveTddBaseline } from '../services/kanban-provider.js';
import { preflightTddPlan, type TddPlanPreflightResult } from '../services/tdd-plan-preflight.js';
import { validateTddPlan, type TddPlanV1 } from '../domain/tdd-plan.js';
import { canonicalDigest, type ContractArtifactStore } from '../domain/execution-contract.js';
import { checklistIdentityOf, collectPlanningSourceRefs, conflictingRequirementNames, parseChecklistIdentityAttachment, unresolvedPrdErrors, validateChecklistBranchAssembly, validatePlanningChecklist, validatePolicyCandidateForChecklist, type PlanningChecklist } from '../domain/planning-checklist.js';
import { verifyPlanningPolicyApproval } from '../services/tdd-plan-confirmation.js';
import { requestV2ChainAcceptance, type V2AcceptanceUserQuestions } from '../services/v2-chain-acceptance.js';
import { planningDraftSnapshot, type PlanningStartProof } from '../services/planning-start-confirmation.js';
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

export interface OpenspecPlanningInput {
  workspaceDir: string | null;
  checklist: PlanningChecklist;
  checklistRef: string; // KB page path 或临时目录路径（checklist 完整资料落点）
  /** /plan: rest 原始需求描述；null=无 /plan: 捕获（回退 checklist.problem 首句/未命名需求）。 */
  requirementName?: string | null;
}

/** 建链依赖（可注入，测试不真探测）。能力快照只从清单读取，/openspec 不探测。 */
export interface OpenspecRouteDeps {
  confirmDraft?: (planning: OpenspecPlanningInput, renew?: boolean) => Promise<{ ok: true; checklist: PlanningChecklist; proof: PlanningStartProof } | { ok: false; reason: string }>;
  restoreStart?: (planning: OpenspecPlanningInput) => Promise<PlanningStartProof | null>;
  validateStart?: (planning: OpenspecPlanningInput) => Promise<boolean>;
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


/** 新链计划闸：缺项/非法 → 拒绝建链（文案指回需求澄清清单）；existingRunner 基线不可解析 → 拒绝建卡。 */
async function resolveTddPlan(
  planning: OpenspecPlanningInput,
  cfg: PrefixRoutes,
  resolveBaseline: NonNullable<OpenspecRouteDeps['resolveBaseline']>,
  runPreflight?: OpenspecRouteDeps['preflightTddPlan'],
): Promise<
  | { ok: true; value: { plan: TddPlanV1; baseline: { ref: string; sha: string } | null } }
  | { ok: false; reason: string; guidance: string }
> {
  const declared = planning.checklist.tddPlan;
  if (!declared) {
    return {
      ok: false, reason: 'clarification-incomplete: tdd-plan',
      guidance: [
        '## 建链被拦截：缺少 TDD 计划（clarification-incomplete: tdd-plan）',
        '新链必须在需求澄清清单中冻结 TDD 计划（existingRunner / plan / unavailable 三态之一），人工批准后才可建链。',
        `处理步骤：回到需求澄清清单，补齐 tddPlan 段后重发 ${cfg.plan} <需求描述>，再发 ${cfg.openspec} 确认。`,
        '禁止：跳过计划直接建链；禁止插件自行猜测语言/runner 或验证命令。',
      ].join('\n'),
    };
  }
  const checked = validateTddPlan(declared);
  if (!checked.ok) {
    return {
      ok: false, reason: 'tdd-plan-invalid',
      guidance: [
        '## 建链被拦截：TDD 计划非法（tdd-plan-invalid）',
        ...checked.errors.map((error) => '- ' + error),
        `处理步骤：修正需求澄清清单的 tddPlan 段后重发 ${cfg.openspec} 确认。`,
      ].join('\n'),
    };
  }
  const plan = checked.value;
  const repoDir = planning.checklist.manifest.repo.localPath || planning.workspaceDir || '';
  const needsBaseline = plan.mode !== 'unavailable' && plan.docsOnly !== true;
  const baseline = needsBaseline ? await resolveBaseline(repoDir, planning.checklist.targetBranch ?? null) : null;
  if (runPreflight) {
    const checkedPlan = await runPreflight(repoDir, planning.checklist.targetBranch ?? null, plan, baseline);
    if (!checkedPlan.ok) {
      return {
        ok: false,
        reason: checkedPlan.code,
        guidance: [
          '## 建链被拦截：需求澄清中的 TDD 预检未通过',
          checkedPlan.reason,
          checkedPlan.recommendation ? `最小候选方案：${JSON.stringify(checkedPlan.recommendation)}` : '',
          '先把仓库证据、候选测试范围、命令、source、依赖与启动影响向用户说明并取得确认；修订并重新保存需求清单后，再发 /openspec。当前没有创建链或规格卡。',
        ].filter(Boolean).join('\n'),
      };
    }
  }
  if (plan.mode === 'unavailable' || plan.docsOnly === true) return { ok: true, value: { plan, baseline: null } };
  if (plan.existingRunner && !baseline) {
    const branch = planning.checklist.targetBranch ?? '(未声明)';
    return {
      ok: false, reason: 'baseline-unresolved',
      guidance: [
        '## 建链被拦截：无法解析 TDD 基线（baseline-unresolved）',
        `目标分支：${branch}；仓库：${repoDir || '(未知)'}`,
        'existingRunner 的 source 必须能在基线提交中核对，因此基线不可解析时拒绝建卡。',
        '处理步骤：确认目标分支已推送到远端或本地存在；无基线时改用 plan 形态（由 bootstrap 创建 source）。',
      ].join('\n'),
    };
  }
  return { ok: true, value: { plan, baseline } };
}

/** 冻结快照缺项时的修法：全部回到澄清阶段处理，链内不补装。 */
function capabilityGuidance(snapshot: CapabilitySnapshot | null, cfg: PrefixRoutes): string {
  const lines = [`## 建链被拦截：${snapshot ? '能力快照不可用（capability-required）' : '缺少能力快照（clarification-incomplete: capabilities）'}`];
  if (snapshot) {
    for (const gap of capabilityGaps(snapshot)) lines.push('- ' + gap);
    const missingMcp = MCP_SERVERS.filter((name) => !snapshot.mcp[name]);
    if (missingMcp.length > 0) lines.push('- 未注册 MCP：' + missingMcp.join(', ') + '（插件不代装，先确认是否为本任务硬依赖并在宿主配置）');
  } else {
    lines.push('新链必须携带澄清阶段冻结的能力快照（三态：available / degraded / blocked），建链阶段不再探测。');
  }
  lines.push(`处理步骤：回到需求澄清清单（${cfg.plan} <需求描述> → planning_checklist_save）完成能力探测与安装/降级确认，再发 ${cfg.openspec} 建链。`);
  lines.push('禁止：跳过澄清直接建链；禁止在建链后补装能力或再提问（链内零提问）。');
  return lines.join('\n');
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
      guidance: '需求清单草稿已保存，确认服务不可用；未创建链、规格卡或任务。',
    };
    const confirmed = await deps.confirmDraft(planning);
    if (!confirmed.ok) return { kind: 'openspec', approved: false, reason: confirmed.reason, rest: parsed.rest,
      guidance: '本次尚未完成清单确认与启动；草稿仍保留，未创建任务。' };
    planning = { ...planning, checklist: confirmed.checklist };
    startApproval = confirmed.proof;
  } else if (planning.checklist.startApprovalRef) {
    startApproval = await deps.restoreStart?.(planning) ?? undefined;
    if (!startApproval) return { kind: 'openspec', approved: false, reason: 'start-approval-invalid', rest: parsed.rest,
      guidance: '启动授权无法与当前清单核对；未创建链或任务。请恢复原批准记录或重新保存草稿。' };
  }
  const prdErrors = unresolvedPrdErrors(planning.checklist);
  if (prdErrors.length > 0) return {
    kind: 'openspec', approved: false, reason: 'checklist-invalid', rest: parsed.rest,
    guidance: `需求澄清清单存在未解决资料：${prdErrors.join('; ')}。补齐后重新保存，未创建链、规格卡或任务。`,
  };
  const admissionMode = deps.v2Admission?.mode ?? 'closed';
  if (admissionMode !== 'closed' && !planning.checklist.executionContract) {
    return {
      kind: 'openspec', approved: false, reason: 'execution-contract-v2-required', rest: parsed.rest,
      guidance: [
        `当前 contracts.v2Admission=${admissionMode}，但澄清清单缺少已批准并可回读的 executionContract。`,
        '为避免新链静默落入 executionContractMode=legacy，本次没有创建链、规格卡或任务。',
        `回到 ${cfg.plan} 补齐有明确来源的 policyCandidate，经用户批准并保存回读后，再发 ${cfg.openspec}。`,
      ].join('\n'),
    };
  }
  if (planning.checklist.executionContract) {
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
    if (planning.workspaceDir !== repoDir) {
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
      : planning.checklist.targetBranch ?? null;
    const assemblyFailure = rejectChecklistBranchAssembly(planning, assembledTargetBranch, parsed.rest);
    if (assemblyFailure) return assemblyFailure;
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
        execution: deps.execution,
        startApproval,
      });
      if (!requested.ok) {
        if (requested.reason === 'start-approval-expired' && deps.confirmDraft) {
          const renewed = await deps.confirmDraft(planning, true);
          if (renewed.ok) return handleOpenspecRoute(message, service, cfg,
            { ...planning, checklist: renewed.checklist }, ownerSessionId, { ...deps, confirmDraft: undefined });
          return { kind: 'openspec', approved: false, reason: renewed.reason, rest: parsed.rest,
            guidance: '未消费的启动确认已过期，本次重新确认未完成；清单仍保留，未创建任务。' };
        }
        return {
          kind: 'openspec', approved: false, reason: `v2-acceptance-${requested.reason}`, rest: parsed.rest,
          guidance: '建链被拦截：主会话尚未为这一条精确验收请求提供可回读的独立批准收据；没有创建链、规格卡或任务，也没有降级为 v1。',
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
        guidance: '本次建链请求已取消；没有创建链、规格卡或任务。',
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
    if (startApproval && !existingAcceptedChain && !existingOpenChain && deps.validateStart && !(await deps.validateStart(planning))) {
      const renewed = !fromDraft && !deps.execution?.signal?.aborted ? await deps.confirmDraft?.(planning, true) : undefined;
      if (renewed?.ok) return handleOpenspecRoute(message, service, cfg,
        { ...planning, checklist: renewed.checklist }, ownerSessionId, { ...deps, confirmDraft: undefined });
      return { kind: 'openspec', approved: false, reason: renewed?.reason ?? 'planning-start-stale', rest: parsed.rest,
        guidance: '清单、基线或权限已变化。请重新核对并确认。未创建链、规格卡或任务。' };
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
        guidance: '执行策略与批准收据匹配，但新建 v2 链未通过当前准入/就绪检查；没有创建链、规格卡或任务，也没有降级为 v1。',
      };
    }
    const chain = await service.createChain({
      title: buildChainTitle(planning.checklist.requirementName ?? planning.requirementName ?? null, parsed.rest, planning.checklist.spec.problem),
      ownerSessionId,
      workspaceDir: planning.workspaceDir,
      checklistContractVersion: 1,
      executionContractVersion: 2,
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
    }, 'human');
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
        ? { ref: assembledTargetBranch, sha: verified.policy.body.repo.baselineSha } : null, cardWriteKey,
      planning.checklist.greenfield === true,
    );
    await service.addSpecCardAttachment(card.id, { name: '需求澄清清单(仓库事实)', kind: 'file-prefetch', ref: planning.checklist.manifest.repo.localPath }, 'v', cardWriteKey);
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
  }
  // 护栏前移（fail-fast）：无 workspaceDir 的链会让 V 在 getVAgent 抛 workspace-unknown
  // 且被 dispatcher 静默吞掉（链上零任务 → 无任何后续事件重试）→ 空壳链死锁。
  // 典型成因：主 agent 进程重启后 planningBySession 重建，仅重存清单未重走 /plan:，
  // workspaceDir 为 null。此处禁止建链建卡，引导用户先 /plan: 重新捕获工作区。
  if (!planning.workspaceDir || !planning.workspaceDir.trim()) {
    return {
      kind: 'openspec', approved: false, reason: 'workspace-unknown', rest: parsed.rest,
      guidance: [
        '## 建链被拦截：workspaceDir 缺失（workspace-unknown）',
        '当前规划上下文没有目标仓库工作区（多为主 agent 重启后清单内存重建所致）。',
        '处理步骤（严格顺序）：',
        '1. 重新发送 ' + cfg.plan + ' <需求描述> 让主 agent 捕获工作区（必要时按提示注册工作区）；',
        '2. 清单仍在时重发 ' + cfg.openspec + ' 确认即可建链；清单丢失则重新澄清后再确认。',
        '禁止：在无工作区时建链建卡；猜测工作区路径。',
      ].join('\n'),
    };
  }
  // 能力快照：澄清阶段已冻结，这里只校验与透传（不探测、不安装、不提问）
  const capability = planning.checklist.capabilities;
  if (!capability) {
    return {
      kind: 'openspec', approved: false, reason: 'clarification-incomplete: capabilities', rest: parsed.rest,
      guidance: capabilityGuidance(null, cfg),
    };
  }
  if (isCapabilitySnapshotBlocked(capability)) {
    return {
      kind: 'openspec', approved: false, reason: 'capability-required', rest: parsed.rest, capability,
      guidance: capabilityGuidance(capability, cfg),
    };
  }
  // TDD 计划：新链建卡前必须已冻结（旧清单缺失 → 拒绝建链，指回需求澄清）；基线只读解析在此完成
  const tdd = await resolveTddPlan(planning, cfg, deps.resolveBaseline ?? resolveTddBaseline, deps.preflightTddPlan);
  if (!tdd.ok) {
    return { kind: 'openspec', approved: false, reason: tdd.reason, rest: parsed.rest, guidance: tdd.guidance, capability };
  }
  const assembledTargetBranch = deps.assembleTargetBranch
    ? deps.assembleTargetBranch(planning.checklist)
    : planning.checklist.targetBranch ?? null;
  const assemblyFailure = rejectChecklistBranchAssembly(planning, assembledTargetBranch, parsed.rest);
  if (assemblyFailure) return { ...assemblyFailure, capability };
  // Direct calls and both memory/KB recovery routes share this pre-write gate.
  const conflictFailure = rejectChecklistConfirmationConflict(planning, parsed.rest);
  if (conflictFailure) return { ...conflictFailure, capability };
  const checklistFailure = rejectInvalidChecklist(planning, parsed.rest);
  if (checklistFailure) return { ...checklistFailure, capability };
  const identityRecord = checklistIdentityAttachment(planning);
  const chain = await service.createChain({
    title: buildChainTitle(planning.checklist.requirementName ?? planning.requirementName ?? null, parsed.rest, planning.checklist.spec.problem),
    ownerSessionId, workspaceDir: planning.workspaceDir,
    checklistContractVersion: 1, // 0.5.2：所有新 /openspec 链启用 checklist contract v1
    capabilities: capability,
  }, 'human');
  // targetBranch：清单声明（P 产出/human 确认）→ 规格卡字段；缺省 null（闸门回落 body 文本）
  const card = await service.createSpecCard(
    chain.id, planning.checklist.spec, 'human', assembledTargetBranch,
    tdd.value.plan, tdd.value.baseline, undefined,
    planning.checklist.greenfield === true,
  );
  await service.addSpecCardAttachment(card.id, { name: '需求澄清清单(仓库事实)', kind: 'file-prefetch', ref: planning.checklist.manifest.repo.localPath }, 'v');
  await service.addSpecCardAttachment(card.id, { name: '需求澄清清单(完整资料)', kind: 'kb', ref: planning.checklistRef }, 'v');
  await service.addSpecCardAttachment(card.id, identityRecord.attachment, 'v');
  await service.approveSpecCard(card.id, 'human');
  const firstCard = await waitFirstCard(service, chain.id);
  return { kind: 'openspec', chainId: chain.id, specCardId: card.id, rest: parsed.rest, firstCard, capability };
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
    'scope=chain 存需求级 projects/<repoSlug>/<chainId>/learnings/；仓库通用经验用 scope=project（projects/<repoSlug>/learnings/，repoSlug 由链 workspaceDir 派生）。',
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
