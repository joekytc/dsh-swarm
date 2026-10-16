// src/domain/delivery-evidence.ts
import type { Handoff } from './types.js';

/**
 * D(execute) 交付物证据判定：
 * 完成交接 metadata 必须带 changed_files（非空）+ (commit_hash | push) 至少其一，
 * 才算具备"实际执行并产出 git 产物"的证据。无证据 → 不判链完成 / kanban_complete 拒绝。
 *
 * changed_files：string[] 或非空字符串——索引性声明（审计索引，供人/DT 评审参考）。
 * 全链仅做非空存在性判断，内容无人消费；声明与实际 diff 的一致性由 DT 评审独立核对（git diff），不在此闸。
 * commit_hash：提交哈希字符串；push：布尔或描述串（已推送）。
 */
export function hasDeliveryEvidence(handoff: Handoff | undefined): boolean {
  if (!handoff) return false;
  const m = handoff.metadata ?? {};
  const changed = m['changed_files'];
  const changedOk = Array.isArray(changed)
    ? changed.length > 0
    : typeof changed === 'string' && changed.trim().length > 0;
  if (!changedOk) return false;
  const commit = m['commit_hash'];
  const commitOk = typeof commit === 'string' && commit.trim().length > 0;
  const push = m['push'];
  const pushOk = push === true || (typeof push === 'string' && push.trim().length > 0);
  return commitOk || pushOk;
}

/** D(execute) 的 TDD 声明（2026-08-26）：tdd 必须存在且结构合法——test_files 与 skipped 二选一（XOR）。
 * 新链（语言无关化）建议同时声明 runner/command/source；缺失**不在本层阻断**——这里不因缺三键返回 false，
 * 老链否则会断流；缺声明由闸走 alarm-skip 留痕（见 gate-policy 的 legacy 分支），语义与错误可由 DT 兜底。 */
export function hasTddDeclaration(handoff: Handoff | undefined): boolean {
  if (!handoff) return false;
  const tdd = (handoff.metadata ?? {})['tdd'] as
    | { skipped?: { reason?: unknown }; test_files?: unknown }
    | undefined;
  if (!tdd || typeof tdd !== 'object') return false;
  const hasSkipped = typeof tdd.skipped === 'object' && tdd.skipped !== null;
  const hasFiles = Array.isArray(tdd.test_files) && tdd.test_files.length > 0;
  if (hasSkipped === hasFiles) return false; // 二选一（XOR）：同时存在或都缺 → 非法
  if (hasSkipped) {
    const skipped = tdd.skipped as { reason?: unknown };
    return typeof skipped['reason'] === 'string' && skipped['reason'].trim().length > 0;
  }
  return true;
}
