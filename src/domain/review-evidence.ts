// src/domain/review-evidence.ts
import type { Handoff, ReviewEvidence } from './types.js';
import { ptReviewArtifactInMetadata, validateV2RoleDelivery } from './role-contract.js';
import type { RoleDeliveryContext } from './role-contract.js';
export {
  validateContractReview,
  validateContractReviewResult,
  validatePlanReviewResult,
} from './review-result-validation.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
export function validateReviewEvidence(
  role: 'pt' | 'dt',
  handoff: Handoff | undefined,
  requireIssueRefs = false,
  dRunner?: string | null,
  requireTddUnavailableApproval = false,
  options?: ReviewEvidenceValidationOptions,
): string[] {
  if (options?.executionContractVersion === 2) {
    if (!options.context) {
      return [options.contextUnavailableReason ?? '[contract-v2] current review context unavailable'];
    }
    if (options.context.phase !== role) return ['[contract-v2] review context phase does not match role'];
    if (!handoff) return ['[contract-v2] handoff missing'];
    const metadata: unknown = handoff.metadata;
    if (!isRecord(metadata)) return ['[contract-v2] handoff metadata must be an object'];
    const rawEvidence = metadata['review_evidence'];
    if (!isRecord(rawEvidence)) return ['[contract-v2] review_evidence missing'];
    if (!Object.prototype.hasOwnProperty.call(rawEvidence, 'target')) return ['[contract-v2] review_evidence.target required'];
    return validateV2RoleDelivery(role, metadata, options.context);
  }

  const missing: string[] = [];
  if (!handoff) return ['handoff missing'];
  const ev = (handoff.metadata ?? {})['review_evidence'] as Partial<ReviewEvidence> | undefined;
  if (!ev || typeof ev !== 'object') return ['review_evidence missing'];
  if (ev.verdict !== 'pass' && ev.verdict !== 'fail') missing.push('review_evidence.verdict');
  if (!Array.isArray(ev.issues)) missing.push('review_evidence.issues');
  if (role === 'dt' && requireIssueRefs && Array.isArray(ev.issues)) {
    ev.issues.forEach((rawIssue, index) => {
      if (typeof rawIssue !== 'object' || rawIssue === null || Array.isArray(rawIssue)) {
        missing.push(`review_evidence.issues[${index}] must be an object`);
        return;
      }
      const issue = rawIssue as { resolved?: unknown; refs?: unknown };
      if (typeof issue.resolved !== 'boolean') {
        missing.push(`review_evidence.issues[${index}].resolved must be boolean`);
        return;
      }
      if (issue.resolved) return;
      // 引用范围由 tasks.md 生命周期闸核对，这里只要求非空。
      if (!Array.isArray(issue.refs) || issue.refs.length === 0
        || issue.refs.some((ref) => typeof ref !== 'string' || !ref.trim())) {
        missing.push(`review_evidence.issues[${index}].refs must be a non-empty array of checklist refs`);
      }
    });
  }
  if (role === 'dt' && requireTddUnavailableApproval && ev.tddUnavailableApproved !== true) {
    missing.push('review_evidence.tddUnavailableApproved 必须为 true（D 的冻结计划为 unavailable，需 DT 显式审批）');
  }
  // 2026-09-15 口径锁死（P1-7，仅 PT）：fail 必须至少一条未解决的 critical/high——
  // persona 口径「fail = 存在 critical/high」机械落地，防 medium 冒充阻断（ch_1_mu235xfz R3 summary 实录）。
  // 全为非阻断项时应输出 pass（issues 作为非阻塞建议留档）。DT 不适用：其实证失败（test/build/diff）
  // 未必伴随 high issue，用 severity 门槛会误放行真问题。
  if (role === 'pt' && ev.verdict === 'fail' && Array.isArray(ev.issues)) {
    const blocking = ev.issues.some((i) => i.resolved !== true && (i.severity === 'critical' || i.severity === 'high'));
    if (!blocking) missing.push('review_evidence.issues (verdict=fail 需至少一条未解决的 critical/high；否则应判 pass)');
  }

  if (role === 'pt') {
    // 计划结构字段：评审须给出被评审计划产物引用（如 artifacts_path/page 结构）——缺则视为证据不足
    if (!ptReviewArtifactInMetadata(handoff.metadata)) {
      missing.push('metadata.artifacts_path (被评审计划的 openspec 目录绝对路径，继承被评审 P 卡) 或 review_evidence.reviewPage');
    }
  } else {
    // DT：实证校验证据（fail 评审同样必须已实证——test 字段必须存在；仅 pass 要求 exit 0）
    if (!ev.test || typeof ev.test !== 'object') missing.push('review_evidence.test');
    // 报错文案带明确键名：agent 不读源码也能一轮自纠（exit_code 等别名一律不收）
    else if (ev.verdict === 'pass' && ev.test['exit'] !== 0) missing.push('review_evidence.test.exit 必须为数字 0（键名 exit，非 exit_code；pass 门槛）');
    const buildOk = ev.build && typeof ev.build === 'object';
    const tcOk = ev.typecheck && typeof ev.typecheck === 'object';
    if (!buildOk && !tcOk) missing.push('review_evidence.build/typecheck');
    // PR1 对齐 build 口径（上方 buildOk/typecheckOk）：lint 必须为结构化对象；null/字符串/数字拒收（lint:null 曾溜闸）。
    // 零 error/warning 属于 V2 新链的交付证据口径（任务7A），由真实 lint 入口核验，不在旧接收端强制。
    const lintOk = !!ev.lint && typeof ev.lint === 'object';
    if (!lintOk) missing.push('review_evidence.lint');
    const diffOk = ev.diff && typeof ev.diff === 'object' && Object.keys(ev.diff).length > 0;
    if (!diffOk) missing.push('review_evidence.diff (non-empty)');
    if (!ev.git || typeof ev.git !== 'object') missing.push('review_evidence.git');
    if (!ev.openCodeReview || typeof ev.openCodeReview !== 'object') missing.push('review_evidence.openCodeReview (ocr/fallback)');
    // TDD 硬要求（2026-08-26）：代码变更必须带 tdd 证据（DT 只读 git 核验 test_first）。
    // 镜像 test.exit 非对称：pass 必须 test_first===true；fail 允许 false 如实记录违规。
    const tdd = ev.tdd as { skipped?: { reason?: unknown }; test_files?: unknown; test_first?: unknown } | undefined;
    if (!tdd || typeof tdd !== 'object') {
      missing.push('review_evidence.tdd');
    } else if (tdd.skipped && typeof tdd.skipped === 'object') {
      // skipped 与 test_files 二选一（XOR）：并存视为非法声明
      if (Array.isArray(tdd.test_files) && tdd.test_files.length > 0) {
        missing.push('review_evidence.tdd (skipped XOR test_files)');
      }
      if (typeof tdd.skipped['reason'] !== 'string' || !tdd.skipped['reason'].trim()) {
        missing.push('review_evidence.tdd (skipped.reason)');
      }
    } else {
      if (!Array.isArray(tdd.test_files) || tdd.test_files.length === 0) {
        missing.push('review_evidence.tdd (test_files)');
      }
      if (ev.test && typeof ev.test === 'object') {
        // DT 一致性（语言无关化）：期望 runner = D 卡声明的 tdd.runner；D 未声明（legacy/老链）回落 vitest。
        // 文案带期望值与实际值，agent 不读源码也能一轮自纠。
        const expectedRunner = typeof dRunner === 'string' && dRunner.trim() ? dRunner.trim() : 'vitest';
        const actualRunner = (ev.test as Record<string, unknown>)['runner'];
        if (actualRunner !== expectedRunner) {
          missing.push(`review_evidence.test.runner 必须为 '${expectedRunner}'（须等于 D 卡声明的 tdd.runner；D 未声明时回落 'vitest'；键名 runner；实际值=${actualRunner === undefined ? '(缺失)' : JSON.stringify(actualRunner)}）`);
        }
      }
      if (ev.verdict === 'pass' && tdd.test_first !== true) {
        missing.push('review_evidence.tdd (test_first=true)');
      }
    }
  }
  return missing;
}
