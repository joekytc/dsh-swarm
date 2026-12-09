// src/services/checklist-lifecycle.ts
/** OpenSpec checklist 生命周期闸（D/DT/W3 complete 前只读核对真实 tasks.md）。
 *  本模块零 IO：读文件与读提交 diff 全部依赖注入；任务状态唯一事实源 = tasks.md 复选框 + 绑定提交 diff。
 *  fail-closed：任何不可验证 → ok:false。 */
import { isAbsolute, join, relative } from 'node:path';
import {
  checklistProgress,
  flippedChecklistRefs,
  parseOpenSpecChecklist,
  resolveChainChecklistContract,
  validateOpenSpecChecklistContractV1,
} from '../domain/openspec-checklist.js';
import type { OpenSpecChecklistContractV1 } from '../domain/openspec-checklist.js';
import { normalizeChecklistReferences } from '../domain/checklist-reference.js';
import { semanticParentDeps } from '../domain/task-parents.js';
import type { ChecklistLifecycleVerdict, ChecklistValidator, BoardState, Handoff, ReviewIssue, Task } from '../domain/types.js';
import type { TddPlanV1 } from '../domain/tdd-plan.js';

export type { ChecklistLifecycleVerdict };

export interface OpenSpecCliResult {
  ok: boolean;
  version?: string;
  errors?: string[];
}

export interface ChecklistLifecycleDeps {
  /** 执行目录（worktree）。null=无法解析 → fail-closed。 */
  resolveExecutionDir(task: Task, handoff: Handoff, state: BoardState): Promise<string | null> | string | null;
  /** 读文本文件；不可读返回 null（缺文件/越界/符号链接等由实现层保证 fail-closed）。 */
  readText(absPath: string): Promise<string | null> | string | null;
  /** Read a file diff in the bound commit; null means the commit cannot be verified. */
  readCommitDiff(commitHash: string, relativeTasksPath: string, cwd: string): Promise<string | null> | string | null;
  /** 冻结的 TDD 计划；缺省/null = 旧链，不做 docsOnly 判定。 */
  tddPlanOf?(task: Task): TddPlanV1 | null;
  /** 可选 OpenSpec CLI 严格校验；null=本机无 CLI，降级本地解析。 */
  validateTasks?(input: { tasksPath: string; execDir: string }): Promise<OpenSpecCliResult | null> | OpenSpecCliResult | null;
}

type LifecycleStage = 'p' | 'd' | 'dt' | 'w3';

/** 阶段识别：p:openspec=P（任务7A 清单预校验）、d:execute=D、dt:review-impl=DT、
 *  w:kb 且语义父=D（D 已终态）=W3；其余（PT/W2）不适用。 */
export function checklistStageOf(task: Task, state: BoardState): LifecycleStage | null {
  if (task.assignee === 'p' && task.mode === 'openspec') return 'p';
  if (task.assignee === 'd' && task.mode === 'execute') return 'd';
  if (task.assignee === 'dt') return 'dt';
  if (task.assignee === 'w' && task.mode === 'kb') {
    const deps = semanticParentDeps(state.tasks.values(), task.chainId, 'w', 'kb');
    return deps.some((x) => x.assignee === 'd') ? 'w3' : null; // W2（父=P）不核对
  }
  return null;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 绑定提交 diff 中某 ref 是否从 [ ] 变为 [x]（CRLF 已归一）。 */
export function commitDiffProvesTransition(diff: string, ref: string): boolean {
  const normalized = diff.replaceAll('\r\n', '\n');
  const marker = '<!--\\s*dsh-task:\\s*' + escapeRegExp(ref) + '\\s*-->';
  const removed = new RegExp('^-(?:\\s*[-*+]?\\s*)?\\[ \\].*' + marker, 'm');
  const added = new RegExp('^\\+(?:\\s*[-*+]?\\s*)?\\[[xX]\\].*' + marker, 'm');
  return removed.test(normalized) && added.test(normalized);
}

const fail = (reason: string): ChecklistLifecycleVerdict => ({ ok: false, reason });
const legacySkip = (chainId: string): ChecklistLifecycleVerdict => ({
  legacy: true, warning: 'checklist lifecycle skipped: legacy chain ' + chainId + ' (no checklist contract)',
});

function containsExactReference(text: string, ref: string): boolean {
  const referenceChar = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}_.-]/u.test(char);
  let from = 0;
  for (;;) {
    const index = text.indexOf(ref, from);
    if (index < 0) return false;
    const before = index > 0 ? [...text.slice(0, index)].at(-1) : undefined;
    const after = [...text.slice(index + ref.length)][0];
    if (!referenceChar(before) && !referenceChar(after)) return true;
    from = index + ref.length;
  }
}

/** P plan targets are named in tasks.md, either by the dsh-task item text or
 *  by the section heading that owns that item. Other prose is not a coverage
 *  source: otherwise a passing mention could hide a missing task binding.
 *
 *  A heading only counts when at least one dsh-task item lives under it. A
 *  heading elsewhere in the file must not vouch for a target that no item
 *  actually binds. */
function checklistCoverageText(markdown: string, items: readonly { text: string }[]): string {
  const owningHeadings = new Set<string>();
  let currentHeading: string | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^\s*#{1,6}\s+\S/.exec(line);
    if (heading) {
      currentHeading = line.trim();
      continue;
    }
    if (currentHeading !== null && /<!--\s*dsh-task:/i.test(line)) owningHeadings.add(currentHeading);
  }
  return [...items.map(item => item.text), ...owningHeadings].join('\n');
}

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
  const handoffEvidence = state.handoffs.get(reviewTask.id)?.metadata?.['review_evidence'];
  const candidateEvidence = typeof evidence === 'object' && evidence !== null
    ? evidence
    : typeof handoffEvidence === 'object' && handoffEvidence !== null ? handoffEvidence : null;
  if (!candidateEvidence || !Array.isArray((candidateEvidence as { issues?: unknown }).issues)) return null;
  const issues = (candidateEvidence as { issues: unknown[] }).issues;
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

/** The P delivery owns the checklist contract it declares; read it from the
 *  delivery metadata and validate its shape before anything else is checked. */
function resolvePContract(handoff: Handoff): OpenSpecChecklistContractV1 | null {
  const raw = handoff.metadata['checklist_contract'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const validated = validateOpenSpecChecklistContractV1(raw);
  return validated.ok ? validated.value : null;
}

function hasImplementationFile(files: string[], tasksPath: string): boolean {
  const sourceFile = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|dart|scala|swift|c|h|cc|cpp|cs|php|rb|sh|sql|vue|svelte|html|css|scss)$/i;
  return files.some((file) => file !== tasksPath && sourceFile.test(file));
}

function tddSkippedReason(handoff: Handoff): string | null {
  const tdd = handoff.metadata?.['tdd'];
  if (typeof tdd !== 'object' || tdd === null) return null;
  const skipped = (tdd as { skipped?: unknown }).skipped;
  if (typeof skipped !== 'object' || skipped === null) return null;
  const reason = (skipped as { reason?: unknown }).reason;
  return typeof reason === 'string' && reason.trim() ? reason.trim() : null;
}

function outOfScope(flipped: string[], extraAfter: string[], scope: Set<string>): string[] {
  return [...new Set([...flipped.filter((ref) => !scope.has(ref)), ...extraAfter])].sort();
}

function validCommitHash(handoff: Handoff): string | null {
  const commitHash = (handoff.metadata ?? {})['commit_hash'];
  if (typeof commitHash !== 'string' || !/^[0-9a-fA-F]{4,40}$/.test(commitHash.trim())) return null;
  return commitHash.trim();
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
  if (stage === 'p') {
    // The plan author is still running, so its own delivery is the contract
    // under review. A chain-level contract is only resolved once P is done.
    const pContract = resolvePContract(handoff);
    if (!pContract) {
      return fail('checklist-contract-invalid: the P delivery must declare checklist_contract with checklistContractVersion 1, artifactsPath and tasksPath');
    }
    if (!chain.workspaceDir || !isAbsolute(chain.workspaceDir)) {
      return fail('[checklist-contract] chain workspaceDir missing — cannot locate tasks.md');
    }
    const rel = relative(chain.workspaceDir, pContract.tasksPath);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      return fail('[checklist-contract] tasksPath outside chain workspace: ' + pContract.tasksPath);
    }
    const pMarkdown = await deps.readText(pContract.tasksPath);
    if (pMarkdown === null) {
      return fail('checklist-tasks-unreadable: ' + pContract.tasksPath + ' — P must create the checklist file before completing the plan card');
    }
    const parsed = parseOpenSpecChecklist(pMarkdown);
    if (!parsed.ok) return fail('checklist-tasks-invalid: ' + parsed.errors.join('; '));
    if (parsed.value.length === 0) return fail('checklist-tasks-invalid: no dsh-task markers found');
    const declared = handoff.metadata['execution_plan'];
    const planItems = declared && typeof declared === 'object' && !Array.isArray(declared)
      ? (declared as { items?: unknown }).items : undefined;
    if (Array.isArray(planItems)) {
      const targetIds = new Set<string>();
      for (const raw of planItems) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const ids = (raw as { targetIds?: unknown }).targetIds;
        if (!Array.isArray(ids)) continue;
        for (const id of ids) if (typeof id === 'string' && id.trim()) targetIds.add(id.trim());
      }
      if (targetIds.size > 0) {
        const coverageText = checklistCoverageText(pMarkdown, parsed.value);
        const covered = new Set<string>();
        for (const targetId of targetIds) {
          if (containsExactReference(coverageText, targetId)) covered.add(targetId);
        }
        const missing = [...targetIds].filter(targetId => !covered.has(targetId));
        if (missing.length > 0) {
          return fail('checklist-target-coverage-missing: the checklist does not name the plan targets ' + missing.join(', ')
            + ' (expected each target in a tasks.md section heading or dsh-task item text)');
        }
      }
    }
    return finishValidation(deps, pContract.tasksPath, chain.workspaceDir);
  }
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
  const worktreeTasksPath = join(execDir, rel);
  const markdown = await deps.readText(worktreeTasksPath);
  if (markdown === null) return fail('checklist tasks file unreadable: ' + worktreeTasksPath);
  const snapshot = parseOpenSpecChecklist(markdown);
  if (!snapshot.ok) return fail('checklist tasks file invalid: ' + snapshot.errors.join('; '));
  const items = snapshot.value;
  if (items.length === 0) return fail('checklist tasks file invalid: no dsh-task markers found');
  const progress = checklistProgress(items);
  if (progress.unfinished.length > 0) return fail('checklist-incomplete: ' + progress.unfinished.join(', '));

  if (stage === 'd') {
    if (chain.executionContractVersion === 2) {
      if (!validCommitHash(handoff)) return fail('checklist commit_hash missing or invalid — cannot verify bound commit');
      const baselineMarkdown = await deps.readText(contract.tasksPath);
      if (baselineMarkdown === null) return fail('checklist baseline unreadable: ' + contract.tasksPath);
      const baseline = parseOpenSpecChecklist(baselineMarkdown);
      if (!baseline.ok) return fail('checklist baseline invalid: ' + baseline.errors.join('; '));
      const approvedRefs = new Set(baseline.value.map(item => item.ref));
      const currentRefs = new Set(items.map(item => item.ref));
      if (approvedRefs.size !== currentRefs.size || [...approvedRefs].some(ref => !currentRefs.has(ref))) {
        return fail('checklist-scope-violation: checklist references differ from the approved baseline');
      }
      const approvedText = new Map(baseline.value.map(item => [item.ref, item.text]));
      const changedText = items.find(item => approvedText.get(item.ref) !== item.text);
      if (changedText) return fail(`checklist-scope-violation: text changed for ref ${changedText.ref}`);
      return finishValidation(deps, worktreeTasksPath, execDir);
    }
    const plan = deps.tddPlanOf?.(task) ?? null;
    const skippedReason = tddSkippedReason(handoff);
    const docsOnly = plan?.docsOnly === true;
    if (skippedReason && plan && !docsOnly && plan.mode !== 'unavailable') {
      return fail('checklist-tdd-skipped-invalid: tdd.skipped is only allowed when the frozen TddPlan is docs-only');
    }
    if (docsOnly && !skippedReason) {
      return fail('checklist-tdd-skipped-missing: docs-only TddPlan requires tdd.skipped.reason');
    }
    const changedFiles = changedFilesOf(handoff);
    if (changedFiles === null) {
      return fail('checklist-changed-files-invalid: v1 D requires changed_files as a non-empty array of repo-relative paths');
    }
    const commitHash = validCommitHash(handoff);
    if (!commitHash) return fail('checklist commit_hash missing or invalid — cannot verify bound commit');
    const tasksPath = rel.replaceAll('\\', '/');
    const linkedRework = Boolean(task.reworkOfTaskId && task.reworkReviewTaskId);

    if (linkedRework) {
      const refs = reworkIssueRefs(task, state);
      if (refs === null) return fail('checklist-rework-review-invalid: cannot resolve issues for ' + task.reworkReviewTaskId);
      if (refs.length === 0) return fail('checklist-rework-review-invalid: no unresolved issue refs');
      const baselineMarkdown = await deps.readText(contract.tasksPath);
      if (baselineMarkdown === null) return fail('checklist baseline unreadable: ' + contract.tasksPath);
      const baseline = parseOpenSpecChecklist(baselineMarkdown);
      if (!baseline.ok) return fail('checklist baseline invalid: ' + baseline.errors.join('; '));
      const known = new Set([...items.map((item) => item.ref), ...baseline.value.map((item) => item.ref)]);
      const unknownRefs = refs.filter((ref) => !known.has(ref));
      if (unknownRefs.length > 0) return fail('checklist-rework-refs-out-of-scope: ' + unknownRefs.join(', '));
      const source = state.tasks.get(task.reworkOfTaskId!);
      const sourceHash = state.handoffs.get(task.reworkOfTaskId!)?.metadata['commit_hash'];
      if (source?.status !== 'done' || typeof sourceHash !== 'string'
        || !/^[0-9a-fA-F]{4,40}$/.test(sourceHash.trim())
        || sourceHash.trim().startsWith(commitHash) || commitHash.startsWith(sourceHash.trim())) {
        return fail('checklist-rework-commit-invalid: repair must bind a new commit after a completed source D');
      }
      let hasRepair = false;
      for (const file of changedFiles.filter((file) => file !== tasksPath)) {
        const repairDiff = await deps.readCommitDiff(commitHash, file, execDir);
        if (repairDiff === null) return fail('checklist commit diff unreadable: ' + commitHash);
        if (repairDiff.trim()) hasRepair = true;
      }
      if (!hasRepair) return fail('checklist-rework-commit-mismatch: bound commit has no repair changes outside tasks.md');
      const diff = await deps.readCommitDiff(commitHash, rel, execDir);
      if (diff === null) return fail('checklist commit diff unreadable: ' + commitHash);
      const outOfScopeFlips = outOfScope(flippedChecklistRefs(diff), [], new Set(refs));
      if (outOfScopeFlips.length > 0) return fail('checklist-scope-violation: ' + outOfScopeFlips.join(', '));
      return finishValidation(deps, worktreeTasksPath, execDir);
    }

    const baselineMarkdown = await deps.readText(contract.tasksPath);
    if (baselineMarkdown === null) return fail('checklist baseline unreadable: ' + contract.tasksPath);
    const baseline = parseOpenSpecChecklist(baselineMarkdown);
    if (!baseline.ok) return fail('checklist baseline invalid: ' + baseline.errors.join('; '));
    const before = checklistProgress(baseline.value);
    if (progress.done - before.done <= 0) return fail('checklist-progress-unchanged');
    const known = new Set(baseline.value.map((item) => item.ref));
    const scope = new Set(before.unfinished);
    const diff = await deps.readCommitDiff(commitHash, rel, execDir);
    if (diff === null) return fail('checklist commit diff unreadable: ' + commitHash);
    const extraAfter = items.map((item) => item.ref).filter((ref) => !known.has(ref));
    const outOfScopeFlips = outOfScope(flippedChecklistRefs(diff), extraAfter, scope);
    if (outOfScopeFlips.length > 0) return fail('checklist-scope-violation: ' + outOfScopeFlips.join(', '));
    const skipPairing = docsOnly || (plan === null && skippedReason !== null);
    if (!skipPairing && !task.reworkOfTaskId) {
      if (!changedFiles.includes(tasksPath) || !hasImplementationFile(changedFiles, tasksPath)) {
        return fail('checklist-commit-pair-mismatch: implementation and tasks.md must share the bound commit');
      }
    }
  }

  if (stage === 'dt') {
    const target = state.tasks.get(task.reworkOfTaskId ?? task.parents[0] ?? '');
    const evidence = handoff.metadata['review_evidence'] as { verdict?: string; issues?: ReviewIssue[] } | undefined;
    const known = new Set(items.map((item) => item.ref));
    // The reviewer names the requirement it rejected: the plan target id.
    // The checklist slice ids are the implementation's own naming, so a target
    // is reviewable exactly when this checklist names it — the same naming
    // the plan coverage gate already accepts.
    const planTargetIds = new Set<string>();
    const planCards = [...state.tasks.values()]
      .filter(value => value.chainId === chain?.id && value.assignee === 'p'
        && value.mode === 'openspec' && value.status === 'done')
      .sort((left, right) => (state.handoffs.get(left.id)?.completedAt ?? 0)
        - (state.handoffs.get(right.id)?.completedAt ?? 0));
    const latestPlan = planCards.at(-1);
    const planItems = latestPlan
      ? state.handoffs.get(latestPlan.id)?.metadata?.['execution_plan']
      : undefined;
    const planItemList = planItems && typeof planItems === 'object' && !Array.isArray(planItems)
      ? (planItems as { items?: unknown }).items : undefined;
    if (Array.isArray(planItemList)) {
      for (const raw of planItemList) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const ids = (raw as { targetIds?: unknown }).targetIds;
        if (!Array.isArray(ids)) continue;
        for (const id of ids) if (typeof id === 'string' && id.trim()) planTargetIds.add(id.trim());
      }
    }
    const coverageText = checklistCoverageText(markdown, items);
    for (const targetId of planTargetIds) {
      if (containsExactReference(coverageText, targetId)) known.add(targetId);
    }
    const unresolvedRefs = (evidence?.issues ?? [])
      .filter((issue) => issue.resolved !== true)
      .flatMap((issue) => issue.refs ?? []);
    // A ref may be a bare logical id or a `<trusted tasks path>#<ref>`
    // reference. Both normalize to the same logical id; an external file with
    // the same name, a path traversal, an unknown id and a malformed ref are
    // all refused.
    const normalized = normalizeChecklistReferences(unresolvedRefs, {
      tasksPath: contract.tasksPath,
      knownRefs: [...known],
      workspaceDir: chain.workspaceDir ?? undefined,
    });
    if (!normalized.ok) {
      // A bare ref that the current checklist does not declare is the
      // "out of scope" case the reviewer already knows; a path, a traversal or
      // a malformed ref is a different failure.
      if (normalized.code === 'reference-unknown') {
        const bare = unresolvedRefs[normalized.index];
        if (typeof bare === 'string' && !bare.includes('#')) {
          return fail('checklist-review-refs-out-of-scope: ' + bare.trim());
        }
      }
      return fail('checklist-review-refs-invalid: ' + normalized.reason);
    }
    const unknown = [...new Set(normalized.refs)].filter((ref) => !known.has(ref));
    if (unknown.length > 0) return fail('checklist-review-refs-out-of-scope: ' + unknown.join(', '));
    if (target?.reworkReviewTaskId && evidence?.verdict === 'pass') {
      const refs = reworkIssueRefs(target, state);
      if (refs === null || refs.length === 0) return fail('checklist-rework-review-invalid: cannot resolve repair issue refs');
      const unresolved = refs.filter((ref) => !evidence.issues?.some((issue) => issue.resolved === true && issue.refs?.includes(ref))
        || evidence.issues?.some((issue) => issue.resolved !== true && issue.refs?.includes(ref)));
      if (unresolved.length) return fail('checklist-rework-review-unresolved: ' + unresolved.join(', '));
    }
  }

  return finishValidation(deps, worktreeTasksPath, execDir);
}

async function finishValidation(
  deps: ChecklistLifecycleDeps,
  worktreeTasksPath: string,
  execDir: string,
): Promise<ChecklistLifecycleVerdict> {
  let validator: ChecklistValidator = 'local';
  if (deps.validateTasks) {
    let result: OpenSpecCliResult | null;
    try {
      result = await deps.validateTasks({ tasksPath: worktreeTasksPath, execDir });
    } catch (error) {
      return fail('checklist validation failed: ' + String(error));
    }
    if (result !== null) {
      if (!result.ok) return fail('checklist validation failed: ' + (result.errors?.join('; ') || 'openspec validate --strict failed'));
      validator = 'cli';
    }
  }
  return { ok: true, validator };
}
