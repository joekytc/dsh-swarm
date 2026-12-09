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

/**
 * The evidence bundle of a delivery that changed no code.
 *
 * The approved rule allows a delivery without a code change when it names the
 * existing implementation, the approved scenarios it covers and the actual
 * verification that was performed. The delivery still has to point at a real
 * commit, so the reviewer can read the implementation that was verified.
 */
export interface NoCodeChangeEvidence {
  /** The commit whose implementation was verified. */
  commitHash: string;
  /** The approved scenario refs this delivery covers. */
  scenarioRefs: readonly string[];
  /** The verification that was actually executed for this delivery. */
  verificationRefs: readonly string[];
}

/**
 * Read the no-code-change evidence bundle, or null when the delivery is not a
 * no-code-change delivery.
 *
 * The bundle is only accepted when it names a real commit, at least one
 * approved scenario and at least one verification: a bare claim that nothing
 * changed is not evidence.
 */
export function noCodeChangeEvidence(handoff: Handoff | undefined): NoCodeChangeEvidence | null {
  if (!handoff) return null;
  const raw = (handoff.metadata ?? {})['no_code_change'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const commitHash = record['commit_hash'];
  if (typeof commitHash !== 'string' || !commitHash.trim()) return null;
  const scenarioRefs = Array.isArray(record['scenario_refs'])
    ? record['scenario_refs'].filter((ref): ref is string => typeof ref === 'string' && ref.trim().length > 0)
    : [];
  if (scenarioRefs.length === 0) return null;
  const verificationRefs = Array.isArray(record['verification_refs'])
    ? record['verification_refs'].filter((ref): ref is string => typeof ref === 'string' && ref.trim().length > 0)
    : [];
  if (verificationRefs.length === 0) return null;
  return { commitHash: commitHash.trim(), scenarioRefs, verificationRefs };
}

/**
 * Whether the delivery carries usable evidence.
 *
 * A code delivery needs the git artifact evidence; a no-code-change delivery
 * needs the evidence bundle instead. Only a checklist change is not enough:
 * that bundle has to name an approved scenario and a real verification.
 */
export function hasAcceptableDeliveryEvidence(handoff: Handoff | undefined): boolean {
  if (hasDeliveryEvidence(handoff)) return true;
  return noCodeChangeEvidence(handoff) !== null;
}

const SOURCE_LIKE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|dart|scala|swift|c|h|cc|cpp|cs|php|rb|sh|sql|vue|svelte|css|scss)$/i;

/**
 * The changed files that carry executable behaviour.
 *
 * Used by the no-code-change delivery check: a delivery may claim it changed
 * no code only when every changed path is documentation or an asset. The
 * extension list is the whole judgement — no linter, no manifest, no runner.
 */
export function sourceLikeChangedFiles(changedFiles: readonly string[]): string[] {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const file of changedFiles) {
    if (!file || file.split('/').includes('..')) continue;
    if (!SOURCE_LIKE_EXTENSIONS.test(file)) continue;
    if (seen.has(file)) continue;
    seen.add(file);
    files.push(file);
  }
  return files;
}

/** The persisted facts a no-code-change delivery is verified against.
 *
 * The bundle itself is a model claim. These are the facts the system can
 * check: the current head commit, the approved scenario refs and the
 * persisted verification runs of this chain.
 */
export interface NoCodeChangeFacts {
  /** The current head commit of the bound worktree. */
  headSha: string | null;
  /** The refs of the approved scenarios of the chain. */
  approvedScenarioRefs: readonly string[];
  /** The ids of the persisted verification runs of this chain. */
  verificationRunIds: readonly string[];
}

/**
 * Whether the no-code-change bundle is verified against the persisted facts.
 *
 * The commit hash has to be the current head, every named scenario has to be
 * an approved scenario of the chain, and every named verification has to be a
 * persisted run of this chain. A self-reported bundle that does not hold up
 * against those facts is not evidence.
 */
export function verifiedNoCodeChangeEvidence(
  handoff: Handoff | undefined,
  facts: NoCodeChangeFacts,
): NoCodeChangeEvidence | null {
  const bundle = noCodeChangeEvidence(handoff);
  if (!bundle) return null;
  if (!facts.headSha || bundle.commitHash !== facts.headSha) return null;
  const approved = new Set(facts.approvedScenarioRefs);
  if (!bundle.scenarioRefs.every(ref => approved.has(ref))) return null;
  const runs = new Set(facts.verificationRunIds);
  if (!bundle.verificationRefs.every(ref => runs.has(ref))) return null;
  return bundle;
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
