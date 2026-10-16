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
export declare function hasDeliveryEvidence(handoff: Handoff | undefined): boolean;
/** D(execute) 的 TDD 声明（2026-08-26）：tdd 必须存在且结构合法——test_files 与 skipped 二选一（XOR）。
 * 新链（语言无关化）建议同时声明 runner/command/source；缺失**不在本层阻断**——这里不因缺三键返回 false，
 * 老链否则会断流；缺声明由闸走 alarm-skip 留痕（见 gate-policy 的 legacy 分支），语义与错误可由 DT 兜底。 */
export declare function hasTddDeclaration(handoff: Handoff | undefined): boolean;
