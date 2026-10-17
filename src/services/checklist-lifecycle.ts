// src/services/checklist-lifecycle.ts
/** OpenSpec checklist 生命周期闸（D/DT/W3 complete 前只读核对真实 tasks.md）。
 *  本模块零 IO：读文件与读提交 diff 全部依赖注入；v1 合同唯一机器权威 = 同链最新已完成 P handoff 的
 *  metadata.checklist_contract（resolveChainChecklistContract）。fail-closed：任何不可验证 → ok:false。 */
import { isAbsolute, join, relative } from 'node:path';
import {
  resolveChainChecklistContract,
  validateChecklistReport,
  validateChecklistSnapshot,
} from '../domain/openspec-checklist.js';
import { semanticParentDeps } from '../domain/task-parents.js';
import type { BoardState, ChecklistLifecycleVerdict, Handoff, ReviewIssue, Task } from '../domain/types.js';

export type { ChecklistLifecycleVerdict };

export interface ChecklistLifecycleDeps {
  /** 执行目录（worktree）。null=无法解析 → fail-closed。 */
  resolveExecutionDir(task: Task, handoff: Handoff, state: BoardState): Promise<string | null> | string | null;
  /** 读文本文件；不可读返回 null（缺文件/越界/符号链接等由实现层保证 fail-closed）。 */
  readText(absPath: string): Promise<string | null> | string | null;
  /** Read a file diff in the bound commit; null means the commit cannot be verified. */
  readCommitDiff(commitHash: string, relativeTasksPath: string, cwd: string): Promise<string | null> | string | null;
}

type LifecycleStage = 'd' | 'dt' | 'w3';

/** 阶段识别：d:execute=D、dt:review-impl=DT、w:kb 且语义父=D（D 已终态）=W3；其余（P/PT/W2）不适用。 */
export function checklistStageOf(task: Task, state: BoardState): LifecycleStage | null {
  if (task.assignee === 'd' && task.mode === 'execute') return 'd';
  if (task.assignee === 'dt') return 'dt';
  if (task.assignee === 'w' && task.mode === 'kb') {
    const deps = semanticParentDeps(state.tasks.values(), task.chainId, 'w', 'kb');
    return deps.some((x) => x.assignee === 'd') ? 'w3' : null; // W2（父=P）不核对
  }
  return null;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 绑定提交 diff 中逐 ref 证明 checkbox 从 [ ] 变 [x]：必须同时出现移除行与勾选行（CRLF 已归一）。 */
export function commitDiffProvesTransition(diff: string, ref: string): boolean {
  const normalized = diff.replaceAll('\r\n', '\n');
  const marker = '<!--\\s*dsh-task:\\s*' + escapeRegExp(ref) + '\\s*-->';
  // diff 行 = 前缀（-/+/空格）+ 原行内容；原行可能是顶格或嵌套的 `- [ ]` / `* [ ]`。
  const removed = new RegExp('^-(?:\\s*[-*+]?\\s*)?\\[ \\].*' + marker, 'm');
  const added = new RegExp('^\\+(?:\\s*[-*+]?\\s*)?\\[[xX]\\].*' + marker, 'm');
  return removed.test(normalized) && added.test(normalized);
}

const ok: ChecklistLifecycleVerdict = { ok: true };
const fail = (reason: string): ChecklistLifecycleVerdict => ({ ok: false, reason });
const legacySkip = (chainId: string): ChecklistLifecycleVerdict => ({
  legacy: true, warning: 'checklist lifecycle skipped: legacy chain ' + chainId + ' (no checklist contract)',
});

function reworkIssueRefs(task: Task, state: BoardState): string[] | null {
  if (!task.reworkOfTaskId || !task.reworkReviewTaskId) return null;
  const reviewTask = state.tasks.get(task.reworkReviewTaskId);
  if (!reviewTask || (reviewTask.reworkOfTaskId ?? reviewTask.parents[0]) !== task.reworkOfTaskId) return null;
  let root = state.tasks.get(task.reworkOfTaskId);
  if (!root) return null;
  while (root.reworkOfTaskId && state.tasks.has(root.reworkOfTaskId)) root = state.tasks.get(root.reworkOfTaskId)!;
  const reviewEvent = [...state.events].reverse().find((event) => event.taskId === reviewTask.id
    && (event.kind === 'review/passed' || event.kind === 'review/failed' || event.kind === 'review/gave-up' || event.kind === 'review/waived'));
  if (!reviewEvent || reviewEvent.kind !== 'review/failed' || String(reviewEvent.payload['targetTaskId'] ?? '') !== root.id) return null;
  const evidence = reviewEvent.payload['evidence'];
  if (typeof evidence !== 'object' || evidence === null || !Array.isArray((evidence as { issues?: unknown }).issues)) return null;
  const issues = (evidence as { issues: unknown[] }).issues;
  const refs: string[] = [];
  for (const raw of issues) {
    if (typeof raw !== 'object' || raw === null) return null;
    const issue = raw as Partial<ReviewIssue>;
    if (typeof issue.resolved !== 'boolean') return null;
    if (issue.resolved) continue;
    if (!Array.isArray(issue.refs) || issue.refs.length === 0
      || issue.refs.some((ref) => typeof ref !== 'string' || !ref.trim())) return null;
    refs.push(...issue.refs.map((ref) => ref.trim()));
  }
  return [...new Set(refs)];
}

function changedFilesOf(handoff: Handoff): string[] | null {
  const files = handoff.metadata?.['changed_files'];
  if (!Array.isArray(files) || files.length === 0
    || files.some((file) => typeof file !== 'string' || !file.trim())) return null;
  const paths = files.map((file) => (file as string).trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, ''));
  if (paths.some((file) => !file || isAbsolute(file) || /^[a-zA-Z]:\//.test(file) || file.split('/').includes('..'))) return null;
  return paths;
}

function hasImplementationFile(files: string[], tasksPath: string): boolean {
  const sourceFile = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|dart|scala|swift|c|h|cc|cpp|cs|php|rb|sh|sql|vue|svelte|html|css|scss)$/i;
  return files.some((file) => file !== tasksPath && sourceFile.test(file));
}

function hasTddSkippedReason(handoff: Handoff): boolean {
  const tdd = handoff.metadata?.['tdd'];
  if (typeof tdd !== 'object' || tdd === null) return false;
  const skipped = (tdd as { skipped?: unknown }).skipped;
  if (typeof skipped !== 'object' || skipped === null) return false;
  const reason = (skipped as { reason?: unknown }).reason;
  return typeof reason === 'string' && reason.trim().length > 0;
}

function isDocumentationOrConfigPath(file: string): boolean {
  const name = file.split('/').at(-1)?.toLowerCase() ?? '';
  return /\.(?:md|mdx|rst|txt|adoc|json|jsonc|json5|ya?ml|toml|ini|cfg|conf|properties|xml|lock)$/i.test(name)
    || ['.editorconfig', '.gitattributes', '.gitignore', '.npmignore', '.npmrc', '.nvmrc', '.prettierignore'].includes(name);
}

/** 纯编排核对（IO 经 deps 注入）。null=阶段不适用；legacy=旧链兼容放行；ok=false=fail-closed。 */
export async function evaluateChecklistLifecycle(
  task: Task,
  handoff: Handoff,
  state: BoardState,
  deps: ChecklistLifecycleDeps,
): Promise<ChecklistLifecycleVerdict> {
  const stage = checklistStageOf(task, state);
  if (!stage) return null;
  const chain = state.chains.get(task.chainId);
  // 升级前旧链无版本标记 → legacy 兼容不阻断；合同存在但链未标记 v1 视为旧链
  if (!chain || chain.checklistContractVersion !== 1) return legacySkip(task.chainId);
  const resolved = resolveChainChecklistContract(state, task.chainId);
  if (resolved.kind === 'legacy') return legacySkip(task.chainId);
  if (resolved.kind === 'invalid') return fail('checklist contract invalid: ' + resolved.errors.join('; '));
  const contract = resolved.contract;
  // tasksPath 是 P 主工作目录绝对源路径；执行目录里按「相对链工作目录」的同路径取副本
  if (!chain.workspaceDir || !isAbsolute(chain.workspaceDir)) return fail('[checklist-contract] chain workspaceDir missing — cannot locate tasks.md');
  const rel = relative(chain.workspaceDir, contract.tasksPath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return fail('[checklist-contract] tasksPath outside chain workspace: ' + contract.tasksPath);
  const execDir = await deps.resolveExecutionDir(task, handoff, state);
  if (!execDir) return fail('checklist execution dir unresolved: no usable worktree_dir was found in the D(execute) handoff metadata. D must submit metadata.worktree_dir as a non-empty absolute worktree path; task-body text is not used. Use kanban_comment to explain the full reason and required action, wait for 任务级人工恢复, then claim before retrying.');
  const markdown = await deps.readText(join(execDir, rel));
  if (markdown === null) return fail('checklist tasks file unreadable: ' + join(execDir, rel));
  const snapshot = validateChecklistSnapshot(contract, markdown);
  if (!snapshot.ok) return fail('checklist snapshot mismatch: ' + snapshot.errors.join('; '));
  const unfinished = snapshot.value.filter((item) => !item.done).map((item) => item.ref);
  if (unfinished.length > 0) return fail('checklist-incomplete: ' + unfinished.join(', '));
  const changedFiles = stage === 'd' ? changedFilesOf(handoff) : null;
  if (stage === 'd' && changedFiles === null) {
    return fail('checklist-changed-files-invalid: v1 D requires changed_files as a non-empty array of repo-relative paths');
  }
  const tddSkipped = stage === 'd' && hasTddSkippedReason(handoff);
  const pureDocumentDeclaration = tddSkipped && changedFiles!.every(isDocumentationOrConfigPath);
  if (tddSkipped && !pureDocumentDeclaration) {
    return fail('checklist-tdd-skipped-invalid: tdd.skipped is only allowed when changed_files contains docs/config paths only');
  }
  if (stage === 'd') {
    const refsToProve = contract.taskRefs;
    let linkedRework = false;
    if (task.reworkOfTaskId) {
      // Legacy rework cards without a stored review link keep the stricter all-ref proof.
      if (task.reworkReviewTaskId) {
        const refs = reworkIssueRefs(task, state);
        if (refs === null) return fail('checklist-rework-review-invalid: cannot resolve issues for ' + task.reworkReviewTaskId);
        const outOfScope = refs.filter((ref) => !contract.taskRefs.includes(ref));
        if (outOfScope.length > 0) return fail('checklist-rework-refs-out-of-scope: ' + outOfScope.join(', '));
        if (refs.length === 0) return fail('checklist-rework-review-invalid: no unresolved issue refs');
        linkedRework = true;
      }
    } else if (!pureDocumentDeclaration) {
      const files = changedFiles!;
      const tasksPath = rel.replaceAll('\\', '/');
      if (!files.includes(tasksPath) || !hasImplementationFile(files, tasksPath)) {
        return fail('checklist-commit-pair-mismatch: implementation and tasks.md must share the bound commit');
      }
    }
    // Initial D deliveries prove checkbox transitions; linked repairs prove their own changed-file commit.
    const commitHash = (handoff.metadata ?? {})['commit_hash'];
    if (typeof commitHash !== 'string' || !/^[0-9a-fA-F]{4,40}$/.test(commitHash.trim())) {
      return fail('checklist commit_hash missing or invalid — cannot verify bound commit');
    }
    if (linkedRework) {
      const source = state.tasks.get(task.reworkOfTaskId!);
      const sourceHash = state.handoffs.get(task.reworkOfTaskId!)?.metadata['commit_hash'];
      if (source?.status !== 'done' || typeof sourceHash !== 'string'
        || !/^[0-9a-fA-F]{4,40}$/.test(sourceHash.trim())
        || sourceHash.trim().startsWith(commitHash.trim()) || commitHash.trim().startsWith(sourceHash.trim())) {
        return fail('checklist-rework-commit-invalid: repair must bind a new commit after a completed source D');
      }
      let hasRepair = false;
      for (const file of changedFiles!.filter(file => file !== rel.replaceAll('\\', '/'))) {
        const repairDiff = await deps.readCommitDiff(commitHash.trim(), file, execDir);
        if (repairDiff === null) return fail('checklist commit diff unreadable: ' + commitHash.trim());
        if (repairDiff.trim()) hasRepair = true;
      }
      if (!hasRepair) return fail('checklist-rework-commit-mismatch: bound commit has no repair changes outside tasks.md');
      return ok;
    }
    const diff = await deps.readCommitDiff(commitHash.trim(), rel, execDir);
    if (diff === null) return fail('checklist commit diff unreadable: ' + commitHash.trim());
    const unproven = refsToProve.filter((ref) => !commitDiffProvesTransition(diff, ref));
    if (unproven.length > 0) return fail('checklist-commit-mismatch: ' + unproven.join(', '));
  }
  if (stage === 'dt') {
    const target = state.tasks.get(task.reworkOfTaskId ?? task.parents[0] ?? '');
    const evidence = handoff.metadata['review_evidence'] as { verdict?: string; issues?: ReviewIssue[] } | undefined;
    if (target?.reworkReviewTaskId && evidence?.verdict === 'pass') {
      const refs = reworkIssueRefs(target, state);
      if (refs === null || refs.length === 0) return fail('checklist-rework-review-invalid: cannot resolve repair issue refs');
      const unresolved = refs.filter(ref => !evidence.issues?.some(issue => issue.resolved === true && issue.refs?.includes(ref))
        || evidence.issues?.some(issue => issue.resolved !== true && issue.refs?.includes(ref)));
      if (unresolved.length) return fail('checklist-rework-review-unresolved: ' + unresolved.join(', '));
    }
  }
  if (stage === 'w3') {
    // W3 交接 report.tasks 必须与真实文件逐条一致（ref/text/order/done），防代勾与漂移
    const report = (handoff.metadata ?? {})['report'];
    const reportCheck = validateChecklistReport(snapshot.value, report, 'v1');
    if (!reportCheck.ok) return fail('checklist report mismatch: ' + reportCheck.errors.join('; '));
  }
  return ok;
}
