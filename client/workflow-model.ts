import type { AuditEvidence, BoardState, Chain, Task } from '../src/domain/types.js';
import { countGreenWindowTrueFailures, countTrueGreenFailures } from '../src/domain/contract-budget.js';
import { canonicalDigest } from '../src/domain/execution-contract.js';
import { acceptanceAppliesTo } from '../src/domain/human-acceptance.js';
import type { GreenFailureEntry, Ref, RunAssessment, RunRecord } from '../src/domain/execution-contract.js';
import { countReviewReworks, MAX_CONTRACT_REVIEW_REWORKS } from '../src/dispatcher/phase-model.js';
import { buildRuntimeView, type RuntimeView, type RuntimeViewStopReason } from '../src/dispatcher/runtime-view.js';
import { pendingRevisionFacts } from '../src/domain/block-recovery.js';
import type { KanbanEvent } from '../src/domain/types.js';

export type WorkflowLineState = 'complete' | 'active' | 'pending' | 'blocked';

/** 链路状态筛选（多选，取并集）：执行中/阻塞/失败/已完成（含归档）。空集合=默认视图（隐藏归档链路）。 */
export type ChainFilter = 'executing' | 'awaiting-merge-confirm' | 'blocked' | 'failed' | 'completed';

export const CHAIN_FILTERS: readonly ChainFilter[] = ['executing', 'awaiting-merge-confirm', 'blocked', 'failed', 'completed'];

export const CHAIN_FILTER_LABEL: Record<ChainFilter, string> = {
  executing: '执行中',
  'awaiting-merge-confirm': '合入待处理',
  blocked: '阻塞',
  failed: '失败',
  completed: '已完成',
};

/** 链路派生状态（供状态筛选/排序复用）。 */
export interface ChainFilterState {
  executing: boolean;
  awaitingMergeConfirm: boolean;
  blocked: boolean;
  failed: boolean;
  completed: boolean;
  archived: boolean;
}

export function chainFilterStateOf(chain: Chain, chainTasks: Task[]): ChainFilterState {
  const archived = chain.status === 'aborted' || (chainTasks.length > 0 && chainTasks.every((t) => t.status === 'archived'));
  // 执行中 不含含 blocked/failed 任务的链（与排序阶梯一致：阻塞→运行中→规划中→已完成），保证筛选互斥直观
  // 链级 blocked 终态（看门狗主拦截的零任务阻塞链）同样归入「阻塞」筛选
  const blocked = chain.status === 'blocked' || chainTasks.some((t) => t.status === 'blocked');
  const failed = chainTasks.some((t) => t.status === 'failed');
  return {
    executing: (chain.status === 'executing' || chain.status === 'awaiting-human-acceptance')
      && !blocked && !failed,
    awaitingMergeConfirm: chain.status === 'awaiting-merge-confirm',
    blocked,
    failed,
    completed: chain.status === 'completed' || chain.status === 'aborted' || archived,
    archived,
  };
}

export interface TaskCardView {
  task: Task;
  contractEvidence: ContractEvidenceView | null;
  phase: string;
  statusLabel: string;
  attention: AttentionKind;
  progressLabel: string;
  activityLabel: string;
  dependencyLabel: string;
  lineState: WorkflowLineState;
  selected: boolean;
  related: boolean;
  blockInfo: BlockInfoView | null;
  /**
   * The shared runtime view of this card.
   *
   * The board and the conversation read the same projection, so the card on
   * the board shows the same lifecycle, the same stop reason and the same
   * available actions as the `kanban_show` / `kanban_chain` output.
   */
  runtime: RuntimeView;
  /** Current waiting object and next step for this card. */
  waiting: WaitingStepView | null;
  /** Human decision facts, options, suggestion and consequence; null for system-managed work. */
  decision: DecisionView | null;
}

export type BlockDisposition = 'continue' | 'external-fixed' | 'redirect' | 'abandon';

export interface BlockInfoView {
  category: 'correctable-exhausted' | 'environment' | 'role-reported' | 'guard-exhausted' | 'plan-revision-required' | 'unknown';
  owner: 'agent' | 'human-env' | 'human-decision' | 'upstream' | 'unknown';
  blockCount: number;
  unblockCount: number;
  lastDisposition: BlockDisposition | null;
  lastResult: 'pending' | 'reblocked' | 'completed' | 'unknown';
  failedChecks: string[];
}

export function blockCategoryLabel(category: BlockInfoView['category']): string {
  if (category === 'correctable-exhausted') return '可自修失败未改完';
  if (category === 'environment') return '环境不可用';
  if (category === 'role-reported') return '角色主动上报';
  if (category === 'guard-exhausted') return '护栏已耗尽';
  if (category === 'plan-revision-required') return '需修订已批准计划';
  return '未分类';
}

export function blockOwnerLabel(owner: BlockInfoView['owner']): string {
  if (owner === 'agent') return '角色自己';
  if (owner === 'human-env') return '人工环境';
  if (owner === 'human-decision') return '待人工决策';
  if (owner === 'upstream') return '上游任务';
  return '责任方未知';
}

export function blockDispositionLabel(disposition: BlockDisposition | null): string {
  if (disposition === 'continue') return '继续修';
  if (disposition === 'external-fixed') return '外部已修复';
  if (disposition === 'redirect') return '换方向';
  if (disposition === 'abandon') return '放弃重建';
  return '未记录';
}

export type ContractRunStatus = 'not-run' | 'unknown' | 'failure' | 'run-fault' | 'satisfied';

export interface ContractEvidenceView {
  runStatus: ContractRunStatus;
  greenFailureCount: number | null;
  greenFailureLimit: number | null;
  ptReviewRounds: number | null;
  dtReviewRounds: number | null;
  reviewRoundLimit: number;
  acceptance: 'unknown';
}

type PlanAdoptionView = {
  policyRef: Ref;
  planRef: Ref;
  budget: Record<string, unknown>;
  obligationBindings: Array<{ itemId: string; obligationIds: string[]; basisRefs: string[] }>;
};
type TaskEventIdentity = {
  id: string; assignee: string; mode: string; parents: string[]; reworkOfTaskId: string | null;
};
type RunAttempt = {
  requestId: string;
  taskId: string;
  planRef: Ref;
  policyRef: Ref;
  itemId: string;
  origin: string;
  identity: string;
  before: Record<string, unknown>;
  argv: string[];
  cwd: string;
  requestedAt: number;
  state: 'requested' | 'running' | 'interrupted';
  seq: number;
  checkpointed: boolean;
  run: RunRecord | null;
};

export interface NextHandlerView {
  taskId: string;
  assignee: Task['assignee'];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Reflect.ownKeys(value);
  return actual.length === keys.length && actual.every(key => typeof key === 'string' && keys.includes(key));
}

function hasKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every(key => Object.hasOwn(value, key));
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? String(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
}

function sameValue(left: unknown, right: unknown): boolean {
  return stableJson(left) === stableJson(right);
}

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function refOf(value: unknown): Ref | null {
  if (!isRecord(value) || !hasExactKeys(value, ['id', 'revision', 'digest']) || !nonBlank(value['id'])
    || !Number.isSafeInteger(value['revision']) || (value['revision'] as number) <= 0
    || typeof value['digest'] !== 'string' || !/^[a-f0-9]{64}$/.test(value['digest'])) return null;
  return { id: value['id'], revision: value['revision'] as number, digest: value['digest'] };
}

function artifactRefOf(value: unknown, requireComplete = false): value is { path: string; sha256: string; mediaType: string; complete: boolean } {
  return isRecord(value) && hasExactKeys(value, ['path', 'sha256', 'mediaType', 'complete'])
    && nonBlank(value['path']) && typeof value['sha256'] === 'string' && /^[a-f0-9]{64}$/.test(value['sha256'])
    && nonBlank(value['mediaType']) && typeof value['complete'] === 'boolean'
    && (!requireComplete || value['complete'] === true);
}

function evidenceRefOf(value: unknown): value is { id: string; artifact: { path: string; sha256: string; mediaType: string; complete: boolean } } {
  return isRecord(value) && hasExactKeys(value, ['id', 'artifact']) && nonBlank(value['id']) && artifactRefOf(value['artifact']);
}

function codeStateOf(value: unknown): boolean {
  if (!isRecord(value) || !hasExactKeys(value, ['repo', 'worktreeDir', 'branch', 'headSha', 'inputDigest', 'inputs', 'inputCoverage'])) return false;
  const repo = value['repo'];
  const inputs = value['inputs'];
  if (!isRecord(repo) || !hasKeys(repo, ['repoDir', 'commonGitDir', 'baselineSha', 'targetBranch'])
    || !nonBlank(repo['repoDir']) || !(repo['commonGitDir'] === null || nonBlank(repo['commonGitDir']))
    || !(repo['baselineSha'] === null || nonBlank(repo['baselineSha'])) || !nonBlank(repo['targetBranch'])
    || !nonBlank(value['worktreeDir']) || !nonBlank(value['branch'])
    || !(value['headSha'] === null || nonBlank(value['headSha']))
    || typeof value['inputDigest'] !== 'string' || !/^[a-f0-9]{64}$/.test(value['inputDigest'])
    || !Array.isArray(inputs) || inputs.length === 0 || !inputs.every(input => artifactRefOf(input))
    || !['complete', 'partial'].includes(String(value['inputCoverage']))) return false;
  if (value['inputCoverage'] === 'complete' && !inputs.every(input => artifactRefOf(input, true))) return false;
  try {
    return canonicalDigest({
      repo, worktreeDir: value['worktreeDir'], branch: value['branch'], inputs,
      inputCoverage: value['inputCoverage'],
    }) === value['inputDigest'];
  } catch {
    return false;
  }
}

function sameRef(left: Ref, right: Ref): boolean {
  return left.id === right.id && left.revision === right.revision && left.digest === right.digest;
}

function latestPlanAdoption(events: readonly KanbanEvent[], chainId: string): PlanAdoptionView | null {
  const event = [...events].filter(value => value.chainId === chainId && value.kind === 'contract/plan-adopted')
    .sort((left, right) => left.seq - right.seq).at(-1);
  if (!event || !hasExactKeys(event.payload, ['chainId', 'planRef', 'expectedPolicyRef', 'expectedPlanRef', 'basisRefs', 'budgetSnapshot', 'obligationBindings'])
    || event.payload['chainId'] !== chainId
    || !(event.payload['expectedPlanRef'] === null || refOf(event.payload['expectedPlanRef']))
    || !Array.isArray(event.payload['basisRefs']) || event.payload['basisRefs'].length === 0
    || !event.payload['basisRefs'].every(nonBlank)) return null;
  const expectedPolicyRef = refOf(event.payload['expectedPolicyRef']);
  const planRef = refOf(event.payload['planRef']);
  const priorPlanRef = event.payload['expectedPlanRef'] === null ? null : refOf(event.payload['expectedPlanRef']);
  let policyRef = expectedPolicyRef;
  if (priorPlanRef) {
    const proposed = [...events].reverse().find(candidate => {
      if (candidate.chainId !== chainId || candidate.kind !== 'contract/plan-proposed' || !isRecord(candidate.payload)) return false;
      const plan = candidate.payload['plan'];
      return isRecord(plan) && refOf(plan['ref']) !== null && sameRef(refOf(plan['ref'])!, planRef!);
    });
    const plan = proposed && isRecord(proposed.payload) && isRecord(proposed.payload['plan']) ? proposed.payload['plan'] : null;
    policyRef = plan && isRecord(plan['body']) ? refOf(plan['body']['policyRef']) : null;
  }
  const budget = event.payload['budgetSnapshot'];
  const rawBindings = event.payload['obligationBindings'];
  if (!policyRef || !planRef || !isRecord(budget) || !Array.isArray(rawBindings)) return null;
  const obligationBindings: PlanAdoptionView['obligationBindings'] = [];
  const itemIds = new Set<string>();
  const obligations = new Set<string>();
  for (const value of rawBindings) {
    if (!isRecord(value) || !hasExactKeys(value, ['itemId', 'obligationIds', 'basisRefs'])
      || !nonBlank(value['itemId']) || itemIds.has(value['itemId'])
      || !Array.isArray(value['obligationIds']) || value['obligationIds'].length === 0 || !value['obligationIds'].every(nonBlank)
      || !Array.isArray(value['basisRefs']) || value['basisRefs'].length === 0 || !value['basisRefs'].every(nonBlank)) return null;
    itemIds.add(value['itemId']);
    for (const id of value['obligationIds']) obligations.add(id);
    obligationBindings.push({ itemId: value['itemId'], obligationIds: [...value['obligationIds']], basisRefs: [...value['basisRefs']] });
  }
  const budgetEntries = Object.entries(budget);
  if (budgetEntries.length !== obligations.size
    || budgetEntries.some(([id, limit]) => !obligations.has(id) || !Number.isSafeInteger(limit) || (limit as number) <= 0)
    || [...obligations].some(id => !Object.hasOwn(budget, id))) return null;
  return { policyRef, planRef, budget, obligationBindings };
}

function planGreenBudget(adoption: PlanAdoptionView | null): { obligationId: string; limit: number } | null {
  if (!adoption?.budget) return null;
  const entries = Object.entries(adoption.budget);
  if (entries.length !== 1) return null;
  const [obligationId, limit] = entries[0]!;
  if (!nonBlank(obligationId) || !Number.isSafeInteger(limit) || (limit as number) <= 0) return null;
  return { obligationId, limit: limit as number };
}

function greenFailureEntries(
  events: readonly KanbanEvent[],
  chainId: string,
  adoption: PlanAdoptionView,
  attempts: readonly RunAttempt[],
): GreenFailureEntry[] | null {
  const eventsById = new Map<string, KanbanEvent>();
  const entriesById = new Map<string, GreenFailureEntry>();
  const runObligations = new Set<string>();
  for (const event of events) {
    if (event.chainId !== chainId || event.kind !== 'contract/failure-ledger-recorded') continue;
    if (!hasExactKeys(event.payload, ['chainId', 'entry']) || event.payload['chainId'] !== chainId
      || !isRecord(event.payload['entry'])) return null;
    const value = event.payload['entry'];
    if (!hasExactKeys(value, ['id', 'chainId', 'obligationId', 'runId', 'action', 'debitId', 'assessmentId', 'basisRefs', 'correctionApprovalId'])
      || value['chainId'] !== chainId || !nonBlank(value['id']) || !nonBlank(value['obligationId'])
      || !nonBlank(value['runId']) || !nonBlank(value['assessmentId'])
      || (value['action'] !== 'debit' && value['action'] !== 'void')
      || !Array.isArray(value['basisRefs']) || value['basisRefs'].length === 0
      || !value['basisRefs'].every(nonBlank) || new Set(value['basisRefs']).size !== value['basisRefs'].length
      || !(value['debitId'] === null || nonBlank(value['debitId']))
      || !(value['correctionApprovalId'] === null || nonBlank(value['correctionApprovalId']))) return null;
    const entry = value as unknown as GreenFailureEntry;
    const prior = entriesById.get(entry.id);
    if (prior && !sameValue(prior, entry)) return null;
    if (!prior) {
      entriesById.set(entry.id, entry);
      eventsById.set(entry.id, event);
    }
  }
  const entries = [...entriesById.values()];
  for (const entry of entries) {
    if (entry.action !== 'debit') continue;
    if (entry.debitId !== null || entry.correctionApprovalId !== null) return null;
    const attemptMatches = attempts.filter(attempt => attempt.run?.id === entry.runId);
    if (attemptMatches.length !== 1) return null;
    const attempt = attemptMatches[0]!;
    const run = attempt.run!;
    const debitEvent = eventsById.get(entry.id)!;
    const assessment = assessmentForRun(events, chainId, run);
    const binding = adoption.obligationBindings.find(value => value.itemId === run.itemId);
    const evidenceById = new Map((assessment?.evidenceRefs ?? []).map(value => [value.id, value]));
    const process = run.process;
    if (debitEvent.taskId !== run.taskId || attempt.taskId !== run.taskId || attempt.state !== 'running'
      || !sameRef(run.planRef, adoption.planRef) || !sameRef(run.policyRef, adoption.policyRef)
      || !binding || !binding.obligationIds.includes(entry.obligationId) || binding.basisRefs.length === 0
      || !run.obligationIds.includes(entry.obligationId)
      || process.exitCode === null || process.exitCode === 0 || process.signal !== null || process.timedOut
      || process.aborted || process.infrastructureError !== null || !sameValue(run.before, run.after)
      || run.before.inputCoverage !== 'complete' || !run.before.inputs.every(input => input.complete)
      || !assessment || assessment.producer !== 'system-adapter' || assessment.category !== 'true-test-failure'
      || entry.assessmentId !== assessment.id
      || assessment.authorTaskId !== null || assessment.authorSessionId !== run.sessionId
      || !assessment.failureObligationIds.includes(entry.obligationId) || assessment.caseCount === null || assessment.caseCount <= 0
      || assessment.evidenceRefs.length === 0
      || !entry.basisRefs.every(ref => evidenceById.get(ref)?.artifact.complete === true)) return null;
    const key = `${entry.runId}:${entry.obligationId}`;
    if (runObligations.has(key)) return null;
    runObligations.add(key);
  }
  const voided = new Set<string>();
  for (const entry of entries) {
    if (entry.action !== 'void') continue;
    const debit = entry.debitId ? entriesById.get(entry.debitId) : null;
    const debitEvent = entry.debitId ? eventsById.get(entry.debitId) : null;
    const voidEvent = eventsById.get(entry.id)!;
    if (!entry.debitId || !debit || debit.action !== 'debit' || !debitEvent || debit.chainId !== entry.chainId
      || debit.obligationId !== entry.obligationId || !entry.correctionApprovalId
      || (voidEvent.taskId !== null && voidEvent.taskId !== debitEvent.taskId)
      || voided.has(entry.debitId!)) return null;
    const approvals = events.filter(event => event.chainId === chainId && event.kind === 'contract/failure-correction-approved'
      && isRecord(event.payload['approval']) && event.payload['approval']['id'] === entry.correctionApprovalId);
    if (approvals.length !== 1) return null;
    const approvalEvent = approvals[0]!;
    const approval = approvalEvent.payload['approval'];
    const debitIds = approvalEvent.payload['debitIds'];
    const context = isRecord(approval) ? approval['context'] : null;
    if (!hasExactKeys(approvalEvent.payload, ['chainId', 'approval', 'debitIds']) || approvalEvent.payload['chainId'] !== chainId
      || approvalEvent.taskId !== null || !isRecord(approval) || !hasExactKeys(approval, ['id', 'requestId', 'candidateDigest', 'context', 'decision', 'source', 'answeredAt'])
      || !nonBlank(approval['requestId']) || typeof approval['candidateDigest'] !== 'string' || !/^[a-f0-9]{64}$/.test(approval['candidateDigest'])
      || approval['decision'] !== 'approved' || approval['source'] !== 'userQuestions'
      || !Number.isFinite(approval['answeredAt']) || (approval['answeredAt'] as number) < 0
      || !isRecord(context) || !hasExactKeys(context, ['kind', 'chainId', 'obligationId', 'debitIds'])
      || context['kind'] !== 'budget-correction' || context['chainId'] !== chainId || context['obligationId'] !== entry.obligationId
      || !Array.isArray(debitIds) || !debitIds.every(nonBlank) || new Set(debitIds).size !== debitIds.length
      || !sameValue(context['debitIds'], debitIds) || !debitIds.includes(entry.debitId)
      || approvalEvent.seq >= voidEvent.seq || debitEvent.seq >= approvalEvent.seq) return null;
    for (const debitId of debitIds) {
      const approved = entriesById.get(debitId);
      if (!approved || approved.action !== 'debit' || approved.chainId !== chainId || approved.obligationId !== entry.obligationId) return null;
    }
    voided.add(entry.debitId!);
  }
  return entries;
}

function taskIdentityFromEvents(events: readonly KanbanEvent[], chainId: string, taskId: string): TaskEventIdentity | null {
  let identity: TaskEventIdentity | null = null;
  for (const event of events) {
    if (event.chainId !== chainId || event.kind !== 'task/created') continue;
    const created = event.payload;
    if (event.taskId !== taskId && created['id'] !== taskId) continue;
    if (event.taskId !== taskId || created['chainId'] !== chainId || created['id'] !== taskId || !nonBlank(created['assignee'])
      || !nonBlank(created['mode']) || !Array.isArray(created['parents']) || !created['parents'].every(nonBlank)
      || !(created['reworkOfTaskId'] === null || nonBlank(created['reworkOfTaskId']))) return null;
    const candidate = {
      id: taskId, assignee: created['assignee'], mode: created['mode'], parents: [...created['parents']],
      reworkOfTaskId: created['reworkOfTaskId'] as string | null,
    };
    if (identity && !sameValue(identity, candidate)) return null;
    identity = candidate;
  }
  return identity;
}

function taskRootIdFromEvents(
  events: readonly KanbanEvent[],
  chainId: string,
  task: TaskEventIdentity,
  assignee: 'p' | 'd',
  mode: 'openspec' | 'execute',
): string | null {
  const visited = new Set<string>();
  let current: TaskEventIdentity | null = task;
  while (current) {
    if (current.assignee !== assignee || current.mode !== mode || visited.has(current.id)) return null;
    visited.add(current.id);
    if (current.reworkOfTaskId === null) return current.id;
    current = taskIdentityFromEvents(events, chainId, current.reworkOfTaskId);
  }
  return null;
}

function reviewCouldBelongToRole(event: KanbanEvent, events: readonly KanbanEvent[], chainId: string, role: 'pt' | 'dt'): boolean {
  const targetKind = role === 'pt' ? 'plan' : 'delivery';
  const review = isRecord(event.payload['review']) ? event.payload['review'] : null;
  if (review && isRecord(review['target']) && review['target']['kind'] === targetKind) return true;
  const taskId = review && nonBlank(review['reviewTaskId']) ? review['reviewTaskId'] : event.taskId;
  return nonBlank(taskId) && taskIdentityFromEvents(events, chainId, taskId)?.assignee === role;
}

function reviewRoundsOf(events: readonly KanbanEvent[], chainId: string, role: 'pt' | 'dt'): number | null {
  const targetKind = role === 'pt' ? 'plan' : 'delivery';
  const records = new Map<string, string>();
  let found = false;
  for (const event of events) {
    if (event.chainId !== chainId || event.kind !== 'contract/review-recorded') continue;
    if (!reviewCouldBelongToRole(event, events, chainId, role)) continue;
    found = true;
    const review = event.payload['review'];
    if (!hasExactKeys(event.payload, ['chainId', 'review']) || event.payload['chainId'] !== chainId
      || !isRecord(review) || !hasExactKeys(review, ['reviewTaskId', 'target', 'result', 'reasonKind'])
      || !nonBlank(review['reviewTaskId']) || event.taskId !== review['reviewTaskId']
      || !isRecord(review['target']) || review['target']['kind'] !== targetKind
      || !hasExactKeys(review['target'], targetKind === 'plan'
        ? ['kind', 'taskId', 'policyRef', 'planRef']
        : ['kind', 'taskId', 'policyRef', 'planRef', 'codeDigest'])
      || !nonBlank(review['target']['taskId']) || !refOf(review['target']['policyRef']) || !refOf(review['target']['planRef'])
      || (targetKind === 'delivery' && (typeof review['target']['codeDigest'] !== 'string'
        || !/^[a-f0-9]{64}$/.test(review['target']['codeDigest'])))
      || !['plan-failure', 'implementation-failure', 'method-revision', 'evidence-supplement', 'technical-recovery', 'accepted']
        .includes(String(review['reasonKind'])) || !artifactRefOf(review['result'], true)) return null;
    const reviewTaskId = review['reviewTaskId'];
    const targetTaskId = (review['target'] as Record<string, unknown>)['taskId'] as string;
    const reviewer = taskIdentityFromEvents(events, chainId, reviewTaskId);
    const target = taskIdentityFromEvents(events, chainId, targetTaskId);
    const reviewerMode = role === 'pt' ? 'review-plan' : 'review-impl';
    const targetAssignee = role === 'pt' ? 'p' : 'd';
    const targetMode = role === 'pt' ? 'openspec' : 'execute';
    if (!reviewer || reviewer.assignee !== role || reviewer.mode !== reviewerMode
      || reviewer.parents.length !== 1 || reviewer.parents[0] !== targetTaskId
      || !target || target.assignee !== targetAssignee || target.mode !== targetMode) return null;
    const targetRootTaskId = taskRootIdFromEvents(events, chainId, target, targetAssignee, targetMode);
    if (!targetRootTaskId) return null;
    const fingerprint = stableJson(review);
    const prior = records.get(reviewTaskId);
    if (prior && prior !== fingerprint) return null;
    records.set(reviewTaskId, fingerprint);
    const terminals = events.filter(candidate => candidate.chainId === chainId
      && ['review/passed', 'review/failed', 'review/gave-up', 'review/waived'].includes(candidate.kind)
      && (candidate.taskId === reviewTaskId || candidate.payload['reviewTaskId'] === reviewTaskId));
    if (terminals.length === 0) return null;
    const terminalFingerprints = new Set<string>();
    let terminalKind: string | null = null;
    for (const terminal of terminals) {
      const passedOrFailed = terminal.kind === 'review/passed' || terminal.kind === 'review/failed';
      const allowed = passedOrFailed ? ['reviewTaskId', 'targetTaskId', 'evidence']
        : terminal.kind === 'review/waived' && Object.hasOwn(terminal.payload, 'reworkTaskId')
          ? ['reviewTaskId', 'targetTaskId', 'reason', 'reworkTaskId', ...(Object.hasOwn(terminal.payload, 'followupReviewTaskId') ? ['followupReviewTaskId'] : [])]
          : terminal.kind === 'review/waived' && Object.hasOwn(terminal.payload, 'followupReviewTaskId')
            ? ['reviewTaskId', 'targetTaskId', 'reason', 'followupReviewTaskId']
            : ['reviewTaskId', 'targetTaskId', 'reason'];
      if (terminal.taskId !== reviewTaskId || terminal.payload['reviewTaskId'] !== reviewTaskId
        || !hasExactKeys(terminal.payload, allowed) || !nonBlank(terminal.payload['targetTaskId'])
        || terminal.payload['targetTaskId'] !== targetRootTaskId
        || (terminal.kind === 'review/gave-up' || terminal.kind === 'review/waived') && !nonBlank(terminal.payload['reason'])
        || passedOrFailed && (!isRecord(terminal.payload['evidence'])
          || terminal.payload['evidence']['verdict'] !== (terminal.kind === 'review/passed' ? 'pass' : 'fail')
          || !Array.isArray(terminal.payload['evidence']['issues']))) return null;
      if (terminalKind !== null && terminalKind !== terminal.kind) return null;
      terminalKind = terminal.kind;
      terminalFingerprints.add(stableJson({ kind: terminal.kind, payload: terminal.payload }));
    }
    if (terminalFingerprints.size !== 1) return null;
  }
  return found && records.size > 0 ? countReviewReworks(events, chainId, role) : null;
}

export function nextHandlerOf(task: Task, events: readonly KanbanEvent[]): NextHandlerView | null {
  const next = new Map<string, { assignee: Task['assignee']; fingerprint: string }>();
  for (const event of events) {
    if (event.chainId !== task.chainId || event.kind !== 'task/created') continue;
    const created = event.payload;
    if (!Array.isArray(created['parents']) || !created['parents'].includes(task.id)) continue;
    const id = created['id'];
    const assignee = created['assignee'];
    if (created['chainId'] !== task.chainId || event.taskId !== id || !nonBlank(id)
      || !['v', 'p', 'pt', 'w', 'd', 'dt'].includes(String(assignee))) return null;
    const candidate = { assignee: assignee as Task['assignee'], fingerprint: stableJson({ assignee, parents: created['parents'] }) };
    const prior = next.get(id);
    if (prior && !sameValue(prior, candidate)) return null;
    next.set(id, candidate);
  }
  if (next.size !== 1) return null;
  const [taskId, { assignee }] = [...next.entries()][0]!;
  return { taskId, assignee };
}

function runIntentOf(event: KanbanEvent, chainId: string): RunAttempt | null {
  const checkpoint = event.kind === 'contract/run-checkpoint';
  if ((event.kind !== 'contract/run-requested' && !checkpoint) || event.chainId !== chainId
    || !hasExactKeys(event.payload, checkpoint ? ['chainId', 'pending'] : ['chainId', 'request', 'before', 'requestedAt', 'effectiveTimeoutMs'])
    || event.payload['chainId'] !== chainId) return null;
  const pending = checkpoint ? event.payload['pending'] : {
    request: event.payload['request'], before: event.payload['before'], requestedAt: event.payload['requestedAt'],
    effectiveTimeoutMs: event.payload['effectiveTimeoutMs'], state: 'requested',
  };
  if (!isRecord(pending) || !hasExactKeys(pending, ['request', 'before', 'requestedAt', 'effectiveTimeoutMs', 'state'])
    || !isRecord(pending['request'])) return null;
  const resolved = pending['request'];
  const request = isRecord(resolved['request']) ? resolved['request'] : null;
  if (!hasExactKeys(resolved, ['request', 'argv', 'cwd', 'command', 'sourceArtifacts', 'selectedFiles', 'environmentRef'])
    || !request || !hasExactKeys(request, ['requestId', 'chainId', 'taskId', 'itemId', 'origin', 'expectedPolicyRef', 'expectedPlanRef', 'selectedFiles'])) return null;
  const policyRef = refOf(request['expectedPolicyRef']);
  const planRef = refOf(request['expectedPlanRef']);
  const before = pending['before'];
  const argv = resolved['argv'];
  const selectedFiles = request['selectedFiles'];
  if (!nonBlank(request['requestId']) || request['chainId'] !== chainId || !nonBlank(request['taskId'])
    || event.taskId !== request['taskId'] || !nonBlank(request['itemId'])
    || !['d-gate', 'red-capture', 'dt-recheck'].includes(String(request['origin']))
    || !policyRef || !planRef || !isRecord(before) || !codeStateOf(before)
    || !Array.isArray(argv) || argv.length === 0 || !argv.every(nonBlank)
    || !Array.isArray(selectedFiles) || !selectedFiles.every(nonBlank)
    || !sameValue(resolved['selectedFiles'], selectedFiles) || !nonBlank(resolved['cwd']) || !nonBlank(resolved['command'])
    || !Array.isArray(resolved['sourceArtifacts']) || !resolved['sourceArtifacts'].every(value => artifactRefOf(value))
    || !artifactRefOf(resolved['environmentRef'])
    || !Number.isFinite(pending['requestedAt']) || (pending['requestedAt'] as number) < 0
    || !Number.isSafeInteger(pending['effectiveTimeoutMs']) || (pending['effectiveTimeoutMs'] as number) <= 0
    || !['requested', 'running', 'interrupted'].includes(String(pending['state']))) return null;
  return {
    requestId: request['requestId'] as string, taskId: request['taskId'] as string, planRef, policyRef,
    itemId: request['itemId'] as string, origin: request['origin'] as string, identity: stableJson({ ...pending, state: 'requested' }),
    before, argv: [...argv] as string[], cwd: resolved['cwd'] as string, requestedAt: pending['requestedAt'] as number,
    state: pending['state'] as RunAttempt['state'], seq: event.seq, checkpointed: checkpoint, run: null,
  };
}

function runFromEvent(event: KanbanEvent, chainId: string): RunRecord | null {
  if (event.chainId !== chainId || event.kind !== 'contract/run-recorded'
    || !hasExactKeys(event.payload, ['chainId', 'run']) || event.payload['chainId'] !== chainId
    || !isRecord(event.payload['run'])) return null;
  const value = event.payload['run'];
  if (!hasExactKeys(value, ['id', 'requestId', 'chainId', 'taskId', 'sessionId', 'policyRef', 'planRef', 'itemId', 'obligationIds', 'origin', 'argv', 'cwd', 'before', 'after', 'startedAt', 'endedAt', 'process', 'stdout', 'stderr'])
    || !['id', 'requestId', 'chainId', 'taskId', 'sessionId', 'itemId'].every(key => nonBlank(value[key]) )
    || value['chainId'] !== chainId || event.taskId !== value['taskId']
    || !['d-gate', 'red-capture', 'dt-recheck'].includes(String(value['origin']))
    || !refOf(value['policyRef']) || !refOf(value['planRef'])
    || !Array.isArray(value['obligationIds']) || !value['obligationIds'].length
    || !value['obligationIds'].every(nonBlank) || new Set(value['obligationIds']).size !== value['obligationIds'].length
    || !Array.isArray(value['argv']) || !value['argv'].length || !value['argv'].every(nonBlank)
    || !nonBlank(value['cwd']) || !isRecord(value['before']) || !isRecord(value['after'])
    || !codeStateOf(value['before']) || !codeStateOf(value['after'])
    || !artifactRefOf(value['stdout']) || !artifactRefOf(value['stderr'])
    || !Number.isFinite(value['startedAt']) || !Number.isFinite(value['endedAt'])
    || (value['endedAt'] as number) < (value['startedAt'] as number) || !isRecord(value['process'])
    || !hasExactKeys(value['process'], ['exitCode', 'signal', 'timedOut', 'aborted', 'infrastructureError'])) return null;
  const process = value['process'];
  if (!(process['exitCode'] === null || Number.isSafeInteger(process['exitCode']))
    || !(process['signal'] === null || nonBlank(process['signal']))
    || typeof process['timedOut'] !== 'boolean' || typeof process['aborted'] !== 'boolean'
    || !(process['infrastructureError'] === null || nonBlank(process['infrastructureError']))) return null;
  return value as unknown as RunRecord;
}

function runHistoryOf(events: readonly KanbanEvent[], chainId: string, adoption: PlanAdoptionView): RunAttempt[] | null {
  const attempts = new Map<string, RunAttempt>();
  const runIds = new Map<string, RunRecord>();
  const ordered = events.filter(event => event.chainId === chainId && (
    event.kind === 'contract/run-requested' || event.kind === 'contract/run-checkpoint' || event.kind === 'contract/run-recorded'
  )).sort((left, right) => left.seq - right.seq);
  for (const event of ordered) {
    if (event.kind === 'contract/run-requested' || event.kind === 'contract/run-checkpoint') {
      const intent = runIntentOf(event, chainId);
      if (!intent) return null;
      if (intent.origin !== 'd-gate') continue;
      if (!sameRef(intent.planRef, adoption.planRef) || !sameRef(intent.policyRef, adoption.policyRef)) return null;
      const prior = attempts.get(intent.requestId);
      if (!prior) {
        if (event.kind === 'contract/run-checkpoint') return null;
        attempts.set(intent.requestId, intent);
        continue;
      }
      if (prior.identity !== intent.identity || prior.taskId !== intent.taskId) return null;
      if (event.kind === 'contract/run-checkpoint' && intent.state !== prior.state) {
        const allowed = (prior.state === 'requested' && (intent.state === 'running' || intent.state === 'interrupted'))
          || (prior.state === 'running' && intent.state === 'interrupted');
        if (!allowed || prior.run) return null;
      }
      if (event.kind === 'contract/run-checkpoint') prior.state = intent.state;
      prior.seq = event.seq;
      prior.checkpointed ||= intent.checkpointed;
      continue;
    }
    const run = runFromEvent(event, chainId);
    if (!run) return null;
    if (run.origin !== 'd-gate') continue;
    const prior = attempts.get(run.requestId);
    const priorRun = runIds.get(run.id);
    if (priorRun && !sameValue(priorRun, run)) return null;
    if (!prior) return null;
    if (prior.run) {
      if (prior.run.id !== run.id || !sameValue(prior.run, run)) return null;
      continue;
    }
    const binding = adoption.obligationBindings.find(value => value.itemId === run.itemId);
    if (prior.state !== 'running' || !binding || !sameRef(run.planRef, prior.planRef)
      || !sameRef(run.policyRef, prior.policyRef) || !sameRef(run.planRef, adoption.planRef)
      || !sameRef(run.policyRef, adoption.policyRef) || run.taskId !== prior.taskId || run.itemId !== prior.itemId
      || run.origin !== prior.origin || !sameValue(run.obligationIds, binding.obligationIds)
      || !sameValue(run.argv, prior.argv) || run.cwd !== prior.cwd || !sameValue(run.before, prior.before)
      || run.startedAt < prior.requestedAt || !sameValue(run.before.repo, run.after.repo)
      || run.before.worktreeDir !== run.after.worktreeDir || run.before.branch !== run.after.branch) return null;
    prior.run = run;
    prior.seq = event.seq;
    runIds.set(run.id, run);
  }
  return [...attempts.values()].sort((left, right) => left.seq - right.seq);
}

function assessmentForRun(events: readonly KanbanEvent[], chainId: string, run: RunRecord): RunAssessment | null {
  const matches = events.filter(event => event.chainId === chainId && event.kind === 'contract/run-assessed'
    && isRecord(event.payload['assessment']) && event.payload['assessment']['runId'] === run.id);
  if (matches.length !== 1) return null;
  const event = matches[0]!;
  const runRecordedEvents = events.filter(candidate => candidate.chainId === chainId && candidate.kind === 'contract/run-recorded'
    && isRecord(candidate.payload['run']) && candidate.payload['run']['id'] === run.id);
  if (runRecordedEvents.length === 0 || runRecordedEvents.some(candidate => candidate.seq >= event.seq)) return null;
  const value = event.payload['assessment'];
  if (!hasExactKeys(event.payload, ['chainId', 'assessment']) || event.payload['chainId'] !== chainId
    || event.taskId !== null || event.author !== 'system' || !isRecord(value)
    || !hasExactKeys(value, ['id', 'runId', 'category', 'producer', 'failureObligationIds', 'authorTaskId', 'authorSessionId', 'caseCount', 'observedFiles', 'evidenceRefs', 'explanation'])
    || !nonBlank(value['id']) || value['runId'] !== run.id
    || !['satisfied', 'true-test-failure', 'expected-red', 'infrastructure', 'zero-tests', 'stale', 'unknown'].includes(String(value['category']))
    || !['system-adapter', 'agent-analysis'].includes(String(value['producer']))
    || !Array.isArray(value['failureObligationIds']) || !value['failureObligationIds'].every(nonBlank)
    || new Set(value['failureObligationIds']).size !== value['failureObligationIds'].length
    || !(value['authorTaskId'] === null || nonBlank(value['authorTaskId'])) || value['authorSessionId'] !== run.sessionId
    || !(value['caseCount'] === null || (Number.isSafeInteger(value['caseCount']) && (value['caseCount'] as number) >= 0))
    || !(value['observedFiles'] === null || (Array.isArray(value['observedFiles']) && value['observedFiles'].every(nonBlank)))
    || !Array.isArray(value['evidenceRefs']) || !value['evidenceRefs'].every(evidenceRefOf)
    || new Set(value['evidenceRefs'].map(ref => (ref as { id: string }).id)).size !== value['evidenceRefs'].length
    || !nonBlank(value['explanation'])) return null;
  if (value['producer'] === 'system-adapter' && value['authorTaskId'] !== null) return null;
  return value as unknown as RunAssessment;
}

function runStatusOf(
  task: Task,
  events: readonly KanbanEvent[],
  attempts: readonly RunAttempt[] | null,
  failures: readonly GreenFailureEntry[] | null,
): ContractRunStatus {
  if (task.assignee !== 'd' || task.mode !== 'execute' || !attempts) return 'unknown';
  const latest = attempts.filter(attempt => attempt.taskId === task.id).at(-1);
  if (!latest) return 'unknown';
  if (latest.state === 'requested') return latest.checkpointed ? 'not-run' : 'unknown';
  if (latest.state === 'interrupted') return 'run-fault';
  if (!latest.run) return 'unknown';
  const { run } = latest;
  const { process } = run;
  if (process.signal !== null || process.timedOut || process.aborted || process.infrastructureError !== null) return 'run-fault';
  const assessment = assessmentForRun(events, run.chainId, run);
  if (!assessment) return 'unknown';
  if (assessment.category === 'infrastructure' && assessment.producer === 'system-adapter') return 'run-fault';
  if (assessment.category === 'true-test-failure' && failures?.some(entry => entry.action === 'debit'
    && entry.chainId === run.chainId && entry.runId === run.id && entry.assessmentId === assessment.id
    && run.obligationIds.includes(entry.obligationId))) return 'failure';
  if (assessment.category === 'satisfied' && assessment.producer === 'system-adapter'
    && process.exitCode === 0 && run.before.inputDigest === run.after.inputDigest) return 'satisfied';
  return 'unknown';
}

function contractRefKeyOf(ref: Ref): string {
  return `${ref.id}@${ref.revision}:${ref.digest}`;
}

type ClientGreenWindow = {
  id: string;
  obligationId: string;
  policyRef: string;
  planRef: string;
  limit: number;
  startingSeq: number;
  seq: number;
};

function clientGreenWindowsOf(events: readonly KanbanEvent[], chainId: string): ClientGreenWindow[] | null {
  const windows: ClientGreenWindow[] = [];
  for (const event of events) {
    if (event.chainId !== chainId || event.kind !== 'runtime/quality-extension-granted') continue;
    if (!hasExactKeys(event.payload, ['window', 'controlRef', 'expectedContractRefs'])
      || !isRecord(event.payload['window'])) return null;
    const window = event.payload['window'];
    if (!isRecord(window) || !isRecord(window['scope'])) return null;
    if (window['scope']['kind'] !== 'green') continue;
    if (!hasKeys(window, ['id', 'chainId', 'scope', 'grantRef', 'policyRef', 'planRef', 'limit', 'startingSeq', 'createdByControlId'])
      || window['chainId'] !== chainId || !nonBlank(window['id']) || !nonBlank(window['policyRef'])
      || !nonBlank(window['planRef']) || !nonBlank(window['scope']['obligationId'])
      || !Number.isSafeInteger(window['limit']) || (window['limit'] as number) <= 0
      || !Number.isFinite(window['startingSeq'])) return null;
    windows.push({
      id: window['id'],
      obligationId: window['scope']['obligationId'],
      policyRef: window['policyRef'],
      planRef: window['planRef'],
      limit: window['limit'] as number,
      startingSeq: window['startingSeq'] as number,
      seq: event.seq,
    });
  }
  return windows;
}

function clientCurrentGreenWindow(
  windows: readonly ClientGreenWindow[] | null,
  adoption: PlanAdoptionView,
  obligationId: string,
): { found: false } | { found: true; window: ClientGreenWindow } | null {
  if (!windows) return null;
  const policyRef = contractRefKeyOf(adoption.policyRef);
  const planRef = contractRefKeyOf(adoption.planRef);
  const window = windows.filter(candidate => candidate.obligationId === obligationId
    && candidate.policyRef === policyRef && candidate.planRef === planRef)
    .sort((left, right) => right.startingSeq - left.startingSeq || right.seq - left.seq)[0];
  return window ? { found: true, window } : { found: false };
}

function clientGreenRunWindowRequests(events: readonly KanbanEvent[], chainId: string): Map<string, readonly string[]> | null {
  const bindings = new Map<string, readonly string[]>();
  for (const event of events) {
    if (event.chainId !== chainId || event.kind !== 'runtime/quality-run-bound') continue;
    if (!hasExactKeys(event.payload, ['runId', 'windowIds', 'identity'])
      || !nonBlank(event.payload['runId']) || !Array.isArray(event.payload['windowIds'])
      || event.payload['windowIds'].length === 0 || !event.payload['windowIds'].every(nonBlank)
      || new Set(event.payload['windowIds']).size !== event.payload['windowIds'].length) return null;
    const windowIds = [...event.payload['windowIds']];
    const prior = bindings.get(event.payload['runId']);
    if (prior && !sameValue(prior, windowIds)) return null;
    if (!prior) bindings.set(event.payload['runId'], windowIds);
  }
  return bindings;
}

/** Projects only persisted v2 contract events; absent or ambiguous evidence remains unknown. */
export function contractEvidenceOf(task: Task, chain: Chain, events: readonly KanbanEvent[]): ContractEvidenceView | null {
  if (chain.executionContractVersion !== 2) return null;
  const adoption = latestPlanAdoption(events, chain.id);
  const budget = planGreenBudget(adoption);
  const attempts = adoption ? runHistoryOf(events, chain.id, adoption) : null;
  const failures = adoption && attempts ? greenFailureEntries(events, chain.id, adoption, attempts) : null;
  const greenWindows = budget ? clientGreenWindowsOf(events, chain.id) : null;
  const activeGreenWindow = budget && adoption
    ? clientCurrentGreenWindow(greenWindows, adoption, budget.obligationId) : null;
  let greenFailureCount: number | null = null;
  let greenFailureLimit: number | null = null;
  if (budget && attempts && failures) {
    if (activeGreenWindow?.found) {
      const bindings = clientGreenRunWindowRequests(events, chain.id);
      if (bindings) {
        const boundRequests = new Set([...bindings.entries()]
          .filter(([, windowIds]) => windowIds.includes(activeGreenWindow.window.id))
          .map(([requestId]) => requestId));
        const windowRunIds = new Set(attempts
          .filter(attempt => boundRequests.has(attempt.requestId) && attempt.run !== null)
          .map(attempt => attempt.run!.id));
        greenFailureCount = countGreenWindowTrueFailures(
          failures, chain.id, budget.obligationId, windowRunIds,
        );
        greenFailureLimit = activeGreenWindow.window.limit;
      }
    } else if (activeGreenWindow?.found === false) {
      greenFailureCount = countTrueGreenFailures(failures, chain.id, budget.obligationId);
      greenFailureLimit = budget.limit;
    }
  }
  const reviewEvents = events.filter(event => event.chainId === chain.id);
  return {
    runStatus: runStatusOf(task, events, attempts, failures),
    greenFailureCount,
    greenFailureLimit,
    ptReviewRounds: reviewRoundsOf(reviewEvents, chain.id, 'pt'),
    dtReviewRounds: reviewRoundsOf(reviewEvents, chain.id, 'dt'),
    reviewRoundLimit: MAX_CONTRACT_REVIEW_REWORKS,
    acceptance: 'unknown',
  };
}

export interface ChainWorkflowView {
  chain: Chain;
  tasks: TaskCardView[];
  blockedSummary: string | null;
  attention: AttentionKind;
  progressLabel: string;
  mergeWarnings: string[];
  /** 收尾现场的说明性留痕（已完成链保留的临时资源），不阻塞流转。 */
  closeoutNotices: string[];
  closeoutStatus: string | null;
  /** D23：链完成验收核对视图（completed 链若存在未确认的 audit-warning，UI 阻塞最终汇报）。 */
  audit: { warned: boolean; confirmed: boolean; resolved: boolean; evidenceCount: number; evidence: AuditEvidence[] } | null;
  /** Task 8A：链级人工验收视图；null=该链没有人工验收项。 */
  acceptance: ChainAcceptanceView | null;
  /** Current waiting object and next step for the chain. */
  waiting: WaitingStepView;
  /** One aggregated human decision for the chain; null for system-managed work. */
  decision: DecisionView | null;
  sortRank: number;
  lastActivityAt: number;
}

export interface WaitingStepView {
  waitingFor: string;
  nextStep: string;
  risk: string | null;
}

export type DecisionCategory =
  | 'spec-approval'
  | 'human-acceptance'
  | 'audit-confirmation'
  | 'budget'
  | 'rework-limit'
  | 'superseded-gate'
  | 'plan-revision'
  | 'd-revision-approval'
  | 'authorization'
  | 'quality-failure'
  | 'exhausted'
  | 'paused'
  | 'unknown';

export interface DecisionView {
  category: DecisionCategory;
  title: string;
  fact: string;
  options: string[];
  suggestion: string | null;
  consequence: string;
  /** Existing events do not persist a decision deadline. */
  deadline: string | null;
  diagnostic: string | null;
}

export interface ChainWaitingInput {
  chain: Chain;
  attention: AttentionKind;
  progressLabel: string;
  blockedSummary: string | null;
  acceptance: ChainAcceptanceView | null;
  audit: ChainWorkflowView['audit'];
  mergeWarnings?: readonly string[];
  decisionRisk?: string | null;
}

function closeoutViewOf(
  chainId: string,
  tasks: readonly Task[],
  events: readonly KanbanEvent[],
  chainCompleted: boolean,
): { warnings: string[]; notices: string[]; status: string | null } {
  let mergeFailure: string | null = null;
  let syncFailure: string | null = null;
  let status: string | null = null;
  let remoteVerified = false;
  let currentBinding: string | null = null;
  let currentTaskId: string | null = null;
  const cleanupFailures = new Set<string>();
  const deliveryIds = new Set(tasks.filter(task => task.assignee === 'd').map(task => task.id));
  for (const event of [...events].sort((left, right) => left.seq - right.seq)) {
    if (event.chainId !== chainId || !event.taskId || !deliveryIds.has(event.taskId)
      || event.author !== 'system') continue;
    if (event.kind === 'chain/closeout-stage') {
      const binding = event.payload['binding'];
      if (!isRecord(binding) || !['repoDir', 'targetBranch', 'featureBranch', 'worktreeDir', 'deliveryCommit']
        .every(key => nonBlank(binding[key]))) continue;
      const identity = `${event.taskId}:${stableJson(binding)}`;
      if (currentBinding !== null && currentBinding !== identity) {
        mergeFailure = null;
        syncFailure = null;
        cleanupFailures.clear();
        remoteVerified = false;
        status = null;
      }
      currentBinding = identity;
      currentTaskId = event.taskId;
      switch (event.payload['stage']) {
        case 'remote-uncertain':
          status = '远端合入结果待核验';
          remoteVerified = false;
          break;
        case 'remote-verified':
          status = '远端已合入，本地同步待处理';
          remoteVerified = true;
          mergeFailure = null;
          break;
        case 'workspace-synced':
          status = '远端已合入，本地已同步，清理待处理';
          syncFailure = null;
          break;
        case 'cleanup-completed':
          status = '远端已合入，本地已同步，临时资源已清理';
          cleanupFailures.clear();
          break;
      }
      continue;
    }
    if (event.kind !== 'task/commented') continue;
    if (currentTaskId !== null && event.taskId !== currentTaskId) continue;
    const body = event.payload['body'];
    if (typeof body !== 'string') continue;
    if (body.startsWith('[merge-failed]')) mergeFailure = `${remoteVerified ? '收尾异常' : '合入未确认'}：${body.slice('[merge-failed]'.length).trim()}`;
    else if (body.startsWith('[merge-done]')) mergeFailure = null;
    else if (body.startsWith('[ff-conflict]')) syncFailure = `本地同步异常：${body.slice('[ff-conflict]'.length).trim()}`;
    else if (body.startsWith('[merge-cleanup-failed]')) cleanupFailures.add(body.slice('[merge-cleanup-failed]'.length).trim());
  }
  // 已完成链的清理失败不再阻塞流转：合入已在远端验收、工作区已同步，
  // 保留现场只是内务未完成——降为说明留痕，避免红色告警长期挂在已完成卡片上。
  // 未完成链上同一事件仍是阻塞项（合入未确认 / 现场未清理）。
  const notices = chainCompleted
    ? [...cleanupFailures].map((detail) => `临时资源已保留（不影响完成）：${detail}`)
    : [];
  const warnings = [
    mergeFailure,
    syncFailure,
    ...(chainCompleted ? [] : [...cleanupFailures].map((detail) => `清理异常：${detail}`)),
  ].filter((value): value is string => value !== null);
  if (notices.length > 0 && status === '远端已合入，本地已同步，清理待处理') {
    status = '远端已合入，本地已同步，临时资源已保留';
  }
  return { warnings, notices, status };
}

export interface ChainAcceptanceView {
  round: number;
  candidateDigest: string;
  finalDTaskId: string;
  dtReviewTaskId: string;
  scenarios: {
    ref: string;
    expected: string;
    operation: string;
    mandatory: boolean;
    status: 'pending' | 'passed' | 'failed' | 'unverifiable';
  }[];
  /** The submitted issue batches of this chain. */
  batches: { batchId: string; round: number; issues: { ref: string; detail: string }[] }[];
  draft: { notes: string[]; issues: { ref: string; detail: string }[] };
  /** The accepted record, when the human accepted the current candidate. */
  accepted: { round: number; candidateDigest: string; acceptedAt: number } | null;
}

/**
 * Build the chain-level human acceptance view.
 *
 * A draft never becomes a result: only the submitted per-scenario results and
 * the recorded acceptance are shown. A chain without a requested candidate has
 * no acceptance panel at all.
 */
function acceptanceViewOf(chainId: string, state: BoardState): ChainAcceptanceView | null {
  const index = state.acceptances;
  const candidate = index?.candidates.get(chainId);
  if (!candidate) return null;
  const savedDraft = index?.drafts.get(chainId);
  const draft = savedDraft?.chainId === candidate.chainId
    && savedDraft.round === candidate.round
    && savedDraft.candidateDigest === candidate.candidateDigest ? savedDraft : undefined;
  const savedAcceptance = index?.acceptances.get(chainId);
  const accepted = savedAcceptance && acceptanceAppliesTo(savedAcceptance, candidate)
    ? savedAcceptance : undefined;
  const resultsByRef = new Map<string, { status: 'pending' | 'passed' | 'failed' | 'unverifiable' }>();
  for (const result of draft?.results ?? []) resultsByRef.set(result.ref, { status: result.status });
  for (const result of accepted?.results ?? []) resultsByRef.set(result.ref, { status: result.status });
  const batches = (index?.batches.get(chainId) ?? []).map(batch => ({
    batchId: batch.batchId,
    round: batch.round,
    issues: batch.issues.map(issue => ({ ref: issue.ref, detail: issue.detail })),
  }));
  return {
    round: candidate.round,
    candidateDigest: candidate.candidateDigest,
    finalDTaskId: candidate.finalDTaskId,
    dtReviewTaskId: candidate.dtReviewTaskId,
    draft: { notes: [...(draft?.notes ?? [])], issues: [...(draft?.issues ?? [])] },
    scenarios: candidate.scenarios.map(scenario => ({
      ref: scenario.ref,
      expected: scenario.expected,
      operation: scenario.operation,
      mandatory: scenario.mandatory,
      status: resultsByRef.get(scenario.ref)?.status ?? 'pending',
    })),
    batches,
    accepted: accepted
      ? { round: accepted.round, candidateDigest: accepted.candidateDigest, acceptedAt: accepted.acceptedAt }
      : null,
  };
}

export function chainAcceptanceOf(chainId: string, state: BoardState): ChainAcceptanceView | null {
  return acceptanceViewOf(chainId, state);
}

export function chainAuditOf(chainId: string, state: BoardState): ChainWorkflowView['audit'] {
  const auditRec = state.auditWarnings.get(chainId);
  return auditRec
    ? {
        warned: true,
        confirmed: auditRec.confirmedAt !== null,
        resolved: auditRec.resolvedAt !== null,
        evidenceCount: auditRec.evidence.length,
        evidence: auditRec.evidence,
      }
    : null;
}

const STATUS_LABEL: Record<Task['status'], string> = {
  triage: '分诊',
  todo: '待办',
  ready: '就绪',
  running: '执行中',
  interrupted: '执行中断',
  blocked: '受阻',
  done: '完成',
  failed: '失败',
  archived: '已归档',
};

export function statusLabelOf(status: Task['status']): string {
  return STATUS_LABEL[status];
}

export function phaseOf(task: Task, ordered: Task[]): string {
  if (task.assignee === 'p') return 'P';
  if (task.assignee === 'd') return 'D';
  if (task.assignee === 'w' && task.mode === 'kb') {
    const dIndex = ordered.findIndex((value) => value.assignee === 'd');
    return dIndex >= 0 && ordered.indexOf(task) > dIndex ? 'W3' : 'W2';
  }
  return task.assignee.toUpperCase();
}

export function lineStateOf(task: Task, selectedTaskId: string | null): WorkflowLineState {
  if (task.status === 'blocked' || task.status === 'failed') return 'blocked';
  if (task.id === selectedTaskId || task.status === 'running') return 'active';
  if (task.status === 'done' || task.status === 'archived') return 'complete';
  return 'pending';
}

function taskOrder(tasks: Task[], state: BoardState): Task[] {
  const seq = new Map<string, number>();
  for (const ev of state.events) {
    if (ev.kind === 'task/created' && ev.taskId) seq.set(ev.taskId, ev.seq);
  }
  return [...tasks].sort((a, b) => {
    const aSeq = seq.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const bSeq = seq.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    return aSeq - bSeq || a.id.localeCompare(b.id);
  });
}

function activityLabel(task: Task, state: BoardState, now: number): string {
  let lastAt = 0;
  for (const h of task.heartbeats) lastAt = Math.max(lastAt, h);
  for (const ev of state.events) {
    if (ev.taskId === task.id) lastAt = Math.max(lastAt, ev.at);
  }
  if (!lastAt) return '待启动';
  const diff = Math.max(0, now - lastAt);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
}

/** 链头警告摘要（2026-09-15 修正）：只反映"当前"状态，不粘历史。
 *  旧实现是纯历史扫描（取链上 seq 最大的 task/blocked|task/failed 的 reason），不看该卡当前状态——
 *  历史阻塞解除/链恢复后警告行永久常驻，且真正停因（chain/blocked，如 stall-watchdog）从不显示。
 *  新优先级：① 链级 blocked → chain/blocked 的 reason（"链为什么停"的第一手原因）；
 *           ② 否则 → 当前处于 blocked/failed 的卡自身最后一次 block/fail 原因；
 *           ③ 均无 → null（警告行不显示；历史原因仍可在卡轨迹查看）。 */
function blockedSummary(chainId: string, state: BoardState): string | null {
  if (state.chains.get(chainId)?.status === 'blocked') {
    const ev = [...state.events].reverse().find((e) => e.chainId === chainId && e.kind === 'chain/blocked');
    return String(ev?.payload['reason'] ?? '') || '链级阻塞（原因未记录）';
  }
  const blockedIds = new Set(
    [...state.tasks.values()]
      .filter((t) => t.chainId === chainId && (t.status === 'blocked' || t.status === 'failed'))
      .map((t) => t.id),
  );
  if (blockedIds.size === 0) return null;
  const ev = [...state.events]
    .reverse()
    .find((e) => e.chainId === chainId && e.taskId !== null && blockedIds.has(e.taskId)
      && (e.kind === 'task/blocked' || e.kind === 'task/failed'));
  return ev ? String(ev.payload['reason'] ?? '') : null;
}

export function blockedSummaryOf(chainId: string, state: BoardState): string | null {
  return blockedSummary(chainId, state);
}

/** Blocked cards expose persisted diagnosis, never inferred role ownership. Older
 *  events without diagnosis remain explicitly unknown. */
export function blockInfoOf(task: Task, events: readonly KanbanEvent[]): BlockInfoView | null {
  if (task.status !== 'blocked') return null;
  const taskEvents = events.filter(event => event.taskId === task.id);
  const blocks = taskEvents.filter(event => event.kind === 'task/blocked');
  const unblocks = taskEvents.filter(event => event.kind === 'task/unblocked');
  const latestBlock = blocks.at(-1) ?? null;
  const latestUnblock = unblocks.at(-1) ?? null;
  const completedAfterBlock = latestBlock && taskEvents.some(event => event.seq > latestBlock.seq && event.kind === 'task/completed');
  const dispositions = new Set<BlockDisposition>(['continue', 'external-fixed', 'redirect', 'abandon']);
  const rawDisposition = latestUnblock?.payload['disposition'];
  const categories = new Set<BlockInfoView['category']>(['correctable-exhausted', 'environment', 'role-reported', 'guard-exhausted', 'plan-revision-required', 'unknown']);
  const owners = new Set<BlockInfoView['owner']>(['agent', 'human-env', 'human-decision', 'upstream', 'unknown']);
  const rawCategory = latestBlock?.payload['category'];
  const rawOwner = latestBlock?.payload['owner'];
  const failedChecks = latestBlock?.payload['diagnosis'];
  return {
    category: typeof rawCategory === 'string' && categories.has(rawCategory as BlockInfoView['category'])
      ? rawCategory as BlockInfoView['category'] : 'unknown',
    owner: typeof rawOwner === 'string' && owners.has(rawOwner as BlockInfoView['owner'])
      ? rawOwner as BlockInfoView['owner'] : 'unknown',
    blockCount: blocks.length,
    unblockCount: unblocks.length,
    lastDisposition: typeof rawDisposition === 'string' && dispositions.has(rawDisposition as BlockDisposition)
      ? rawDisposition as BlockDisposition : null,
    // Currently blocked after an earlier release is the persisted, observable outcome.
    lastResult: latestUnblock ? (completedAfterBlock ? 'completed' : 'reblocked') : 'pending',
    failedChecks: isRecord(failedChecks) && Array.isArray(failedChecks['failedChecks'])
      ? failedChecks['failedChecks'].map(String) : [],
  };
}

export type AttentionKind = 'system' | 'human-decision' | 'paused' | 'unknown';

export interface TaskAttention {
  kind: AttentionKind;
  reason: string;
  waitingFor: 'system' | 'upstream' | 'human' | null;
}

export function compactInterruptionReason(reason: string): string {
  const value = reason.replace(/\s+/g, ' ').trim();
  if (/closeout-missing|returned idle without a task completion/i.test(value)) return '会话中断，未提交完成结果';
  if (/green-verification-required|runtime-unavailable|verification.*required/i.test(value)) return '运行中断，尚未取得完整验证证据';
  if (!value) return '运行会话已中断';
  return value.length > 96 ? `${value.slice(0, 93)}…` : value;
}

const HUMAN_DECISION_REASON = /(?:stall-watchdog|create-failed|config-error|plan-revision|method-revision|gave_up|gate bounced|green-limit|rework-limit|(?:retry|rework|failure|tool|attempt|guard|budget|infra-retry)[-_ ]?(?:exhausted|limit)|(?:重试|返工|失败|工具|预算|护栏)(?:已)?耗尽|(?:达到|超过)(?:重试|返工|预算|护栏)?上限|exhaust(?:ed|ion)|耗尽|approval|authorization|budget|预算|审批|豁免|waiv(?:e|ed|er)|requires?\s+(?:approval|authorization))/i;
const AUTH_DECISION_REASON = /(permission[-_ ]?denied|unauthori[sz]ed|未授权)/i;
const AUTH_RECOVERY_REASON = /(?:unauthori[sz]ed|permission[-_ ]?denied|未授权).{0,80}(?:retry|retri|recover|恢复|重试)/i;
const SYSTEM_RECOVERABLE_REASON = /((?:^|[^a-z])lock(?:[^a-z]|$)|model-unavailable|stale[-_ ]?session|session[-_ ]|snapshot|transient\s+io|temporary\s+io|临时\s*io|kb[-_ ]?(unreachable|insufficient|linkage)|plugin|field|schema|runtime-adoption-required|stale-reclaim|互链|快照|锁|会话失效|插件异常|字段错误)/i;
const SYSTEM_RECOVERY_SIGNAL = /(?:system\s+retry|retry\s+scheduled|auto[-_ ]?recover|自动重试|系统重试|系统恢复|scheduled\s+retry|recovering\s+automatically)/i;
const HUMAN_OWNERS = new Set(['human-decision']);
const SYSTEM_OWNERS = new Set(['agent', 'human-env', 'upstream']);
const HUMAN_CATEGORIES = new Set(['real-quality-failure', 'plan-revision-required', 'guard-exhausted', 'permission-denied']);
const SYSTEM_CATEGORIES = new Set([
  'environment', 'correctable-exhausted', 'role-reported', 'environment-unavailable',
  'runtime-assembly', 'session-protocol', 'correctable-input', 'contract-evidence-missing',
]);

/**
 * User attention classification for persisted failure reasons.
 *
 * Real approval, budget, authorization and exhaustion decisions take precedence
 * over incidental system nouns (lock, session, snapshot, plugin, field), while
 * genuine system recovery keeps its system-managed classification.
 */
export function recoveryAttentionOfReason(reason: string): AttentionKind {
  const value = reason.trim();
  if (!value) return 'unknown';
  if (HUMAN_DECISION_REASON.test(value)) return 'human-decision';
  if (SYSTEM_RECOVERY_SIGNAL.test(value)) return 'system';
  if (AUTH_RECOVERY_REASON.test(value)) return 'system';
  if (AUTH_DECISION_REASON.test(value)) return 'human-decision';
  if (SYSTEM_RECOVERABLE_REASON.test(value)) return 'system';
  return 'unknown';
}

function structuredAttention(category: string | null, owner: string | null): AttentionKind {
  if (category === 'permission-denied') return 'human-decision';
  if (category && HUMAN_CATEGORIES.has(category)) return 'human-decision';
  if (owner && HUMAN_OWNERS.has(owner)) return 'human-decision';
  if (category && SYSTEM_CATEGORIES.has(category)) return 'system';
  if (owner && SYSTEM_OWNERS.has(owner)) return 'system';
  return 'unknown';
}

function reasonAttention(reason: string): AttentionKind {
  return recoveryAttentionOfReason(reason);
}

function combinedAttention(reason: string, category: string | null, owner: string | null): AttentionKind {
  const structured = structuredAttention(category, owner);
  if (structured === 'human-decision') return 'human-decision';
  const byReason = reasonAttention(reason);
  if (byReason === 'human-decision') return 'human-decision';
  if (byReason === 'system') return 'system';
  if (structured === 'system') return 'system';
  return 'unknown';
}

function interruptedAttentionOf(
  task: Task,
  events: readonly KanbanEvent[],
  runtime: RuntimeView | null,
): TaskAttention | null {
  if (task.status !== 'interrupted') return null;
  const stop = runtime?.stop ?? (() => {
    const latest = [...events].reverse().find(event => event.taskId === task.id && event.kind === 'runtime/interrupted');
    if (!latest) return null;
    const payload = latest.payload;
    return {
      code: String(payload['code'] ?? 'unknown'),
      category: String(payload['category'] ?? 'unknown'),
      confidence: String(payload['confidence'] ?? 'unknown'),
      detail: String(payload['detail'] ?? ''),
      evidenceRefs: Array.isArray(payload['evidenceRefs']) ? payload['evidenceRefs'].map(String) : [],
    } as RuntimeViewStopReason;
  })();
  if (!stop) return null;
  const reason = stop.detail;
  if (stop.code === 'user-cancelled') return { kind: 'paused', reason, waitingFor: null };
  if (stop.code === 'green-limit' || stop.code === 'rework-limit') {
    return { kind: 'human-decision', reason, waitingFor: 'human' };
  }
  if (stop.code === 'configuration-invalid') {
    return { kind: 'system', reason, waitingFor: 'system' };
  }
  const attention = combinedAttention(reason, stop.category, null);
  if (attention === 'human-decision') {
    return { kind: 'human-decision', reason, waitingFor: 'human' };
  }
  return {
    kind: 'system',
    reason,
    waitingFor: runtime?.waitingFor ? 'upstream' : 'system',
  };
}

function phaseGateAttentionOf(task: Task, runtime: RuntimeView | null): TaskAttention | null {
  if (task.status !== 'done' || !runtime?.v2 || runtime.stop?.code !== 'rework-limit') return null;
  const action = runtime.actions.find(candidate => candidate.kind === 'continue');
  if (!action || action.kind !== 'continue' || action.target.kind !== 'orchestration') return null;
  const phase = task.assignee === 'pt' && task.mode === 'review-plan'
    ? 'pt'
    : task.assignee === 'dt' && task.mode === 'review-impl' ? 'dt' : null;
  if (!phase || action.target.phase !== phase) return null;
  return { kind: 'human-decision', reason: runtime.stop.detail, waitingFor: 'human' };
}

function blockedAttentionOf(task: Task, events: readonly KanbanEvent[]): TaskAttention | null {
  if (task.status !== 'blocked') return null;
  const latest = [...events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
  if (!latest) return null;
  const payload = latest.payload;
  const fact = isRecord(payload['failureFact']) ? payload['failureFact'] : null;
  const category = typeof payload['category'] === 'string'
    ? payload['category']
    : typeof fact?.['category'] === 'string' ? fact['category'] : null;
  const owner = typeof payload['owner'] === 'string'
    ? payload['owner']
    : typeof fact?.['owner'] === 'string' ? fact['owner'] : null;
  const reason = typeof payload['reason'] === 'string' ? payload['reason'] : '';
  const attention = combinedAttention(reason, category, owner);
  if (attention === 'human-decision') {
    return { kind: 'human-decision', reason, waitingFor: 'human' };
  }
  if (attention === 'system') {
    return { kind: 'system', reason, waitingFor: 'system' };
  }
  if (!category && !owner) return null;
  return { kind: 'unknown', reason, waitingFor: null };
}

function failedAttentionOf(task: Task, events: readonly KanbanEvent[]): TaskAttention | null {
  if (task.status !== 'failed') return null;
  const latest = [...events].reverse().find(event => event.taskId === task.id && event.kind === 'task/failed');
  if (!latest) return null;
  const payload = latest.payload;
  const fact = isRecord(payload['failureFact']) ? payload['failureFact'] : null;
  const category = typeof payload['category'] === 'string'
    ? payload['category']
    : typeof fact?.['category'] === 'string' ? fact['category'] : null;
  const owner = typeof payload['owner'] === 'string'
    ? payload['owner']
    : typeof fact?.['owner'] === 'string' ? fact['owner'] : null;
  const reason = typeof payload['reason'] === 'string' ? payload['reason'] : '';
  const attention = combinedAttention(reason, category, owner);
  if (attention === 'human-decision') {
    return { kind: 'human-decision', reason, waitingFor: 'human' };
  }
  if (payload['infra'] === true || attention === 'system') {
    return { kind: 'system', reason, waitingFor: 'system' };
  }
  return { kind: 'unknown', reason, waitingFor: null };
}

const ATTENTION_PRIORITY: Record<AttentionKind, number> = {
  'human-decision': 3,
  system: 2,
  paused: 1,
  unknown: 0,
};

/**
 * One priority fold for all cards in a chain.
 *
 * A real human decision always wins over system-managed recovery, regardless
 * of task order. Each card is classified at most once.
 */
function chainTaskAttentionKind(
  tasks: readonly Task[],
  events: readonly KanbanEvent[],
  runtimeOf?: (task: Task) => RuntimeView | null,
  attentionById?: ReadonlyMap<string, TaskAttention>,
): AttentionKind {
  let strongest: AttentionKind = 'unknown';
  let hasInterrupted = false;
  for (const task of tasks) {
    if (task.status === 'interrupted') hasInterrupted = true;
    const runtime = runtimeOf?.(task) ?? null;
    const phaseGate = task.status === 'done' && runtime?.stop?.code === 'rework-limit'
      && runtime.actions.some(action => action.kind === 'continue' && action.target.kind === 'orchestration');
    if (task.status !== 'blocked' && task.status !== 'failed' && task.status !== 'interrupted' && !phaseGate) continue;
    const kind = (attentionById?.get(task.id) ?? taskAttentionOf(task, events, runtime)).kind;
    if (ATTENTION_PRIORITY[kind] > ATTENTION_PRIORITY[strongest]) strongest = kind;
  }
  if (strongest === 'unknown' && hasInterrupted) return 'paused';
  return strongest;
}

/**
 * Classify what the current card needs from the user.
 *
 * Only persisted facts are used. Missing or legacy diagnosis stays unknown so
 * the existing human entry is never silently removed.
 */
export function taskAttentionOf(
  task: Task,
  events: readonly KanbanEvent[],
  runtime: RuntimeView | null = null,
): TaskAttention {
  return interruptedAttentionOf(task, events, runtime)
    ?? phaseGateAttentionOf(task, runtime)
    ?? blockedAttentionOf(task, events)
    ?? failedAttentionOf(task, events)
    ?? { kind: 'unknown', reason: '', waitingFor: null };
}

export function chainAttentionOf(chain: Chain, events: readonly KanbanEvent[]): { kind: AttentionKind; reason: string } {
  if (chain.status !== 'blocked') return { kind: 'unknown', reason: '' };
  const latest = [...events].reverse().find(event => event.chainId === chain.id && event.kind === 'chain/blocked');
  const reason = typeof latest?.payload['reason'] === 'string' ? latest.payload['reason'] : '';
  return { kind: combinedAttention(reason, null, null), reason };
}

export function chainProgressLabel(
  chain: Chain,
  events: readonly KanbanEvent[],
  tasks: readonly Task[] = [],
  runtimeOf?: (task: Task) => RuntimeView | null,
  attentionById?: ReadonlyMap<string, TaskAttention>,
): string {
  if (chain.status === 'completed') return '整链完成';
  if (chain.status === 'awaiting-human-acceptance') return '待人工验收';
  if (chain.status === 'awaiting-merge-confirm') return '系统收尾中';
  if (chain.status === 'aborted') return '已中止';
  if (chain.status === 'blocked') {
    const attention = chainAttentionOf(chain, events);
    if (attention.kind === 'system') return '系统处理中';
    if (attention.kind === 'human-decision') return '待你决定';
    return '链路受阻';
  }
  if (chain.status === 'planning') {
    const cardEvent = [...events].reverse().find(event => event.chainId === chain.id
      && (event.kind === 'spec-card/created' || event.kind === 'spec-card/approved'));
    return cardEvent?.kind === 'spec-card/created' ? '待审批' : '规划中';
  }
  const attention = chainTaskAttentionKind(tasks, events, runtimeOf, attentionById);
  if (attention === 'human-decision') return '待你决定';
  if (attention === 'system') return '系统处理中';
  if (attention === 'paused') return '已暂停';
  return '进行中';
}

export function chainAttentionKind(
  chain: Chain,
  tasks: readonly Task[],
  events: readonly KanbanEvent[],
  runtimeOf?: (task: Task) => RuntimeView | null,
  attentionById?: ReadonlyMap<string, TaskAttention>,
): AttentionKind {
  if (chain.status === 'blocked') return chainAttentionOf(chain, events).kind;
  if (chain.status === 'awaiting-human-acceptance') return 'human-decision';
  if (chain.status === 'awaiting-merge-confirm') return 'system';
  if (chain.status === 'completed' || chain.status === 'aborted') return 'unknown';
  const attention = chainTaskAttentionKind(tasks, events, runtimeOf, attentionById);
  if (attention !== 'unknown') return attention;
  if (chain.status === 'planning') {
    const cardEvent = [...events].reverse().find(event => event.chainId === chain.id
      && (event.kind === 'spec-card/created' || event.kind === 'spec-card/approved'));
    if (cardEvent?.kind === 'spec-card/created') return 'human-decision';
  }
  return 'unknown';
}

export function taskProgressLabel(
  task: Task,
  events: readonly KanbanEvent[],
  runtime: RuntimeView | null = null,
): string {
  if (task.status === 'done') return '卡片已完成';
  if (task.status === 'archived') return '已归档';
  if (task.status === 'interrupted' || task.status === 'blocked' || task.status === 'failed') {
    const attention = taskAttentionOf(task, events, runtime);
    if (task.status === 'interrupted' && attention.kind === 'system'
      && runtime?.v2) return '中断';
    if (task.status === 'blocked' && attention.kind === 'system' && runtime?.v2) return '已阻塞';
    return progressLabelOfAttention(attention.kind, statusLabelOf(task.status));
  }
  return statusLabelOf(task.status);
}

function progressLabelOfAttention(kind: AttentionKind, fallback: string): string {
  if (kind === 'system') return '系统处理中';
  if (kind === 'paused') return '已暂停';
  if (kind === 'human-decision') return '待你决定';
  return fallback;
}

const SPEC_APPROVAL_OPTION = '在规格详情核对后批准或退回修订';
const ACCEPTANCE_OPTIONS = ['逐项记录必验结果并接受', '提交问题批次进入返工', '保存讨论草稿（不推进）'];
const AUDIT_OPTION = '确认产物归属，解除最终汇报阻塞';
const BUDGET_OPTION = '在任务卡批准追加有限验证预算，或收窄范围/停止';
const REWORK_OPTION = '在任务卡批准新增返工窗口，或停止返工';
const REVISION_FOLLOWUP_OPTION = '等待 D 通过受控修订路径提交方法修订结果';
const D_REVISION_APPROVAL_OPTION = '在拥有者主会话调用 kanban_approve_tdd_revision 并通过 Ask Me 批准或拒绝';
const AUTHORIZATION_OPTION = '授予或拒绝所需权限';
const QUALITY_OPTION = '决定接受现状、调整范围或停止交付';
const EXHAUSTED_OPTION = '决定是否追加恢复窗口、调整范围或停止';
const PAUSED_OPTION = '按需恢复执行或保持暂停';

function decisionCategoryOf(
  reason: string,
  taskStatus: Task['status'] | null,
  runtime: RuntimeView | null,
  chainStatus: Chain['status'],
  categoryHint?: string | null,
  failureCode?: string | null,
): DecisionCategory {
  if (chainStatus === 'awaiting-human-acceptance') return 'human-acceptance';
  if (failureCode === 'revision-approval-required') return 'd-revision-approval';
  const qualityContinuation = runtime?.actions.find(action =>
    action.kind === 'continue' && (runtime.stop?.code === 'green-limit' || runtime.stop?.code === 'rework-limit'));
  if (runtime?.stop?.code === 'green-limit') {
    return qualityContinuation?.kind === 'continue' && qualityContinuation.grantsWindow === false
      ? 'superseded-gate' : 'budget';
  }
  if (runtime?.stop?.code === 'rework-limit') {
    return qualityContinuation?.kind === 'continue' && qualityContinuation.grantsWindow === false
      ? 'superseded-gate' : 'rework-limit';
  }
  if (taskStatus === 'interrupted' && runtime?.stop?.code === 'user-cancelled') return 'paused';
  if (/green-limit|budget|预算/i.test(reason)) return 'budget';
  if (/rework-limit|返工.*(?:上限|耗尽|超限)/i.test(reason)) return 'rework-limit';
  if (categoryHint === 'permission-denied') return 'authorization';
  if (categoryHint === 'plan-revision-required') return 'plan-revision';
  if (categoryHint === 'guard-exhausted') return 'exhausted';
  if (/plan-revision-required|method-revision-required|plan-revision|method-revision|计划.*修订|方法.*修订/i.test(reason)) {
    return 'plan-revision';
  }
  if (/permission[-_ ]?denied|unauthori[sz]ed|authorization|未授权|需要授权/i.test(reason)) return 'authorization';
  if (categoryHint === 'real-quality-failure') return 'quality-failure';
  if (/real-quality-failure|真实失败|质量/i.test(reason)) return 'quality-failure';
  if (/stall-watchdog|create-failed|config-error|gave_up|exhausted|耗尽|上限|超限/i.test(reason)) return 'exhausted';
  return 'unknown';
}

function decisionCategoryLabel(category: DecisionCategory): string {
  switch (category) {
    case 'spec-approval': return '待审批';
    case 'human-acceptance': return '待人工验收';
    case 'audit-confirmation': return '待确认产物归属';
    case 'budget': return '预算已耗尽';
    case 'rework-limit': return '返工已达上限';
    case 'superseded-gate': return '旧质量门禁已被取代';
    case 'plan-revision': return '需修订已批准计划';
    case 'd-revision-approval': return '待批准方法修订';
    case 'authorization': return '需要授权';
    case 'quality-failure': return '交付质量需裁决';
    case 'exhausted': return '自动恢复已耗尽';
    case 'paused': return '已暂停';
    case 'unknown': return '需要你决定';
  }
}

function decisionSuggestionOf(category: DecisionCategory): string | null {
  switch (category) {
    case 'spec-approval': return '核对规格内容与风险后，再决定批准或退回修订。';
    case 'human-acceptance': return '逐项核对必验场景后，再决定接受或提交问题批次。';
    case 'audit-confirmation': return '核对证据中的路径与来源后，再确认产物归属。';
    case 'budget': return '先确认失败是否属于同一验证项，再决定是否追加有限的验证预算。';
    case 'rework-limit': return '先核对未关闭的评审问题，再决定是否追加返工窗口。';
    case 'superseded-gate': return '合同修订已取代旧质量窗口；继续只会清理旧门禁，不会追加新窗口。';
    case 'plan-revision': return '先核对修订对范围、风险和预算的影响，再批准或拒绝。';
    case 'd-revision-approval': return '先核对候选对批准方法、范围、风险和预算的影响，再在拥有者主会话通过 Ask Me 批准或拒绝。';
    case 'authorization': return '只对明确的权限和用途授予访问，不扩大授权范围。';
    case 'quality-failure': return '先核对失败证据与影响范围，再决定接受、调整范围或停止。';
    case 'exhausted': return '先核对已尝试的恢复与当前缺口，再决定下一步。';
    case 'paused': return '确认是否仍需继续该任务。';
    case 'unknown': return null;
  }
}

function decisionConsequenceOf(category: DecisionCategory): string {
  switch (category) {
    case 'spec-approval': return '不决定时，链路停留在规划阶段，不会创建执行卡。';
    case 'human-acceptance': return '不决定时，链路停留在人工验收，W3 不会创建。';
    case 'audit-confirmation': return '不确认时，最终汇报保持阻塞。';
    case 'budget': return '不决定时，当前卡保持中断，不会继续执行验证。';
    case 'rework-limit': return '不决定时，当前评审阶段保持暂停，不会生成下一轮返工。';
    case 'superseded-gate': return '不决定时，旧门禁保持原状，不会自动继续或消耗新预算。';
    case 'plan-revision': return '不决定时，当前任务保持阻塞，不会使用未批准的计划或方法。';
    case 'd-revision-approval': return '不决定时，D 保持阻塞，不会使用未批准的方法执行。';
    case 'authorization': return '不授权时，当前任务保持阻塞，不会执行越界操作。';
    case 'quality-failure': return '不决定时，当前任务保持阻塞，不会继续交付。';
    case 'exhausted': return '不决定时，自动恢复不会继续，任务保持当前状态。';
    case 'paused': return '不操作时，任务保持暂停，不会自动恢复。';
    case 'unknown': return '不决定时，当前任务保持现有状态，不会自动推进。';
  }
}

function decisionOptionsOf(category: DecisionCategory): string[] {
  switch (category) {
    case 'spec-approval': return [SPEC_APPROVAL_OPTION];
    case 'human-acceptance': return [...ACCEPTANCE_OPTIONS];
    case 'audit-confirmation': return [AUDIT_OPTION];
    case 'budget': return [BUDGET_OPTION];
    case 'rework-limit': return [REWORK_OPTION];
    case 'superseded-gate': return ['清理已取代的旧门禁并继续'];
    case 'plan-revision': return [REVISION_FOLLOWUP_OPTION];
    case 'd-revision-approval': return [D_REVISION_APPROVAL_OPTION];
    case 'authorization': return [AUTHORIZATION_OPTION];
    case 'quality-failure': return [QUALITY_OPTION];
    case 'exhausted': return [EXHAUSTED_OPTION];
    case 'paused': return [PAUSED_OPTION];
    case 'unknown': return [];
  }
}

function decisionViewOf(input: {
  category: DecisionCategory;
  fact: string;
  diagnostic?: string | null;
  options?: readonly string[];
}): DecisionView {
  const options = input.options ? [...input.options] : decisionOptionsOf(input.category);
  return {
    category: input.category,
    title: decisionCategoryLabel(input.category),
    fact: input.fact,
    options,
    suggestion: decisionSuggestionOf(input.category),
    consequence: decisionConsequenceOf(input.category),
    deadline: null,
    diagnostic: input.diagnostic?.trim() || null,
  };
}

function latestEventOf(
  events: readonly KanbanEvent[],
  predicate: (event: KanbanEvent) => boolean,
): KanbanEvent | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (predicate(event)) return event;
  }
  return null;
}

function taskFailurePayloadOf(task: Task, events: readonly KanbanEvent[]): {
  reason: string;
  category: string | null;
  failureFactCode: string | null;
  nextAction: string | null;
} {
  const kind = task.status === 'blocked' ? 'task/blocked'
    : task.status === 'failed' ? 'task/failed'
      : task.status === 'interrupted' ? 'runtime/interrupted' : null;
  if (!kind) return { reason: '', category: null, failureFactCode: null, nextAction: null };
  const event = latestEventOf(events, value => value.taskId === task.id && value.kind === kind);
  if (!event) return { reason: '', category: null, failureFactCode: null, nextAction: null };
  const payload = event.payload;
  const fact = isRecord(payload['failureFact']) ? payload['failureFact'] : null;
  return {
    reason: typeof payload['reason'] === 'string' ? payload['reason']
      : typeof payload['detail'] === 'string' ? payload['detail'] : '',
    category: typeof payload['category'] === 'string'
      ? payload['category']
      : typeof fact?.['category'] === 'string' ? fact['category'] : null,
    failureFactCode: typeof fact?.['code'] === 'string' ? fact['code'] : null,
    nextAction: typeof fact?.['nextAction'] === 'string' ? fact['nextAction'] : null,
  };
}

function revisionApprovalOption(candidateId: string | null): string {
  return candidateId
    ? `在拥有者主会话调用 kanban_approve_tdd_revision(${candidateId}) 并通过 Ask Me 批准或拒绝`
    : D_REVISION_APPROVAL_OPTION;
}

function pendingRevisionCandidateId(
  task: Task,
  events: readonly KanbanEvent[],
  failure: ReturnType<typeof taskFailurePayloadOf>,
  revisionCandidates?: readonly unknown[],
): string | null {
  for (const candidate of revisionCandidates ?? []) {
    if (!isRecord(candidate)) continue;
    if (typeof candidate['id'] === 'string' && candidate['id'].trim()) return candidate['id'].trim();
    const nested = isRecord(candidate['candidate']) ? candidate['candidate'] : null;
    if (typeof nested?.['id'] === 'string' && nested['id'].trim()) return nested['id'].trim();
  }
  const comment = latestEventOf(events, event => event.taskId === task.id && event.kind === 'task/commented'
    && typeof event.payload['body'] === 'string' && String(event.payload['body']).startsWith('[revision-request] candidateId='));
  const fromComment = comment
    ? /^\[revision-request\] candidateId=([^;\s]+)/.exec(String(comment.payload['body']))?.[1] : undefined;
  if (fromComment) return fromComment;
  return failure.nextAction
    ? /^Review candidate (\S+) in the owning session/i.exec(failure.nextAction)?.[1] ?? null
    : null;
}

function dRevisionDecisionFact(candidateId: string | null): string {
  return candidateId
    ? `D 已提交方法修订候选 ${candidateId}，等待拥有者主会话通过 Ask Me 明确批准；未批准前不会使用新方法继续。`
    : 'D 已提交方法修订候选，等待拥有者主会话通过 Ask Me 明确批准；未批准前不会使用新方法继续。';
}

export function taskDecisionOf(
  task: Task,
  events: readonly KanbanEvent[],
  attention: TaskAttention,
  runtime: RuntimeView | null,
  revisionCandidates?: readonly unknown[],
): DecisionView | null {
  if (attention.kind === 'human-decision') {
    const failure = taskFailurePayloadOf(task, events);
    const reason = (attention.reason || failure.reason).trim();
    const category = decisionCategoryOf(reason, task.status, runtime, 'executing', failure.category, failure.failureFactCode);
    const diagnostic = reason || null;
    let fact = reason || '当前任务需要你做出业务决定。';
    let options = decisionOptionsOf(category);
    if (category === 'd-revision-approval') {
      const candidateId = pendingRevisionCandidateId(task, events, failure, revisionCandidates);
      fact = dRevisionDecisionFact(candidateId);
      options = [revisionApprovalOption(candidateId)];
    } else if (category === 'budget') {
      const evidence = runtime?.stop?.evidenceRefs.filter(ref => ref.startsWith('quality-obligation:')) ?? [];
      const obligations = evidence.map(ref => ref.slice('quality-obligation:'.length));
      const label = obligations.length > 0 ? `：${obligations.join('、')}` : '';
      fact = reason.includes('GREEN') || reason.includes('budget')
        ? reason
        : `同一验证项的真实失败已达到验证失败预算上限${label}，需要你决定是否授予新的有限窗口。`;
    } else if (category === 'rework-limit') {
      const roleRef = runtime?.stop?.evidenceRefs.find(ref => ref.startsWith('rework-role:'))?.slice('rework-role:'.length);
      const role = roleRef ? roleRef.toUpperCase() : '评审';
      fact = reason || `${role} 返工次数已达上限，需要你决定是否授予新的有限返工窗口。`;
    } else if (category === 'superseded-gate') {
      fact = reason || '当前合同修订已取代旧质量窗口；继续会清理旧门禁，不会追加新窗口。';
    }
    const view = decisionViewOf({
      category,
      fact,
      diagnostic,
      options,
    });
    return view;
  }
  return null;
}

export function chainDecisionOf(
  chain: Chain,
  events: readonly KanbanEvent[],
  tasks: readonly Task[],
  attention: AttentionKind,
  progressLabel: string,
  blockedSummary: string | null,
  acceptance: ChainAcceptanceView | null,
  audit: ChainWorkflowView['audit'],
  revisionCandidatesByTask?: ReadonlyMap<string, readonly unknown[]>,
  runtimeOf?: (task: Task) => RuntimeView | null,
): DecisionView | null {
  const pendingAudit = audit !== null && !audit.confirmed && !audit.resolved;
  if (attention !== 'human-decision' && progressLabel !== '待审批' && progressLabel !== '待人工验收' && !pendingAudit) return null;
  if (chain.status === 'planning') {
    const cardEvent = latestEventOf(events, event => event.chainId === chain.id
      && (event.kind === 'spec-card/created' || event.kind === 'spec-card/approved'));
    if (cardEvent?.kind === 'spec-card/created') {
      const title = typeof cardEvent.payload['title'] === 'string' && cardEvent.payload['title'].trim()
        ? cardEvent.payload['title'].trim() : chain.title;
      return decisionViewOf({
        category: 'spec-approval',
        fact: `规格「${title}」已生成，等待审批；未批准前不会创建执行卡。`,
        options: [SPEC_APPROVAL_OPTION],
      });
    }
  }
  if (chain.status === 'awaiting-human-acceptance') {
    const mandatory = acceptance?.scenarios.filter(scenario => scenario.mandatory).length ?? 0;
    const fact = mandatory > 0
      ? `候选交付已通过独立评审，${mandatory} 个必验场景待你验收；通过前不会创建 W3。`
      : '候选交付已通过独立评审，等待你确认验收；通过前不会创建 W3。';
    return decisionViewOf({
      category: 'human-acceptance',
      fact,
      options: ACCEPTANCE_OPTIONS,
    });
  }
  if (audit && !audit.confirmed && !audit.resolved) {
    return decisionViewOf({
      category: 'audit-confirmation',
      fact: `收尾审计发现 ${audit.evidenceCount} 条待处理问题；确认前最终汇报保持阻塞。`,
      options: [AUDIT_OPTION],
    });
  }
  if (chain.status === 'blocked') {
    const latest = latestEventOf(events, event => event.chainId === chain.id && event.kind === 'chain/blocked');
    const reason = typeof latest?.payload['reason'] === 'string' ? latest.payload['reason'].trim() : '';
    const category = decisionCategoryOf(reason, null, null, chain.status);
    const view = decisionViewOf({
      category,
      fact: reason || '链路已阻塞，需要你决定是否恢复。',
      diagnostic: reason || blockedSummary,
    });
    return {
      ...view,
      options: ['人工恢复链路（需填写恢复理由）'],
      suggestion: view.suggestion ?? '先核对阻塞原因与已完成进度，再决定是否人工恢复链路。',
    };
  }
  const humanTasks = tasks.filter(task => task.status === 'blocked' || task.status === 'failed' || task.status === 'interrupted');
  const attentionOf = (task: Task) => taskAttentionOf(task, events, runtimeOf?.(task) ?? null);
  const first = humanTasks.find(task => attentionOf(task).kind === 'human-decision');
  if (!first) return null;
  const taskAttention = attentionOf(first);
  const failure = taskFailurePayloadOf(first, events);
  const reason = (taskAttention.reason || failure.reason).trim();
  const category = decisionCategoryOf(reason, first.status, runtimeOf?.(first) ?? null, chain.status, failure.category, failure.failureFactCode);
  const humanCount = humanTasks.filter(task => attentionOf(task).kind === 'human-decision').length;
  if (category === 'd-revision-approval') {
    const candidateId = pendingRevisionCandidateId(first, events, failure, revisionCandidatesByTask?.get(first.id));
    const detail = dRevisionDecisionFact(candidateId);
    return decisionViewOf({
      category,
      fact: humanCount > 1 ? `本链有 ${humanCount} 个待决定事项；先处理「${first.title}」：${detail}` : detail,
      diagnostic: reason || null,
      options: [revisionApprovalOption(candidateId)],
    });
  }
  const fact = humanCount > 1
    ? `本链有 ${humanCount} 个待决定事项；先处理「${first.title}」：${reason || '需要你做出业务决定。'}`
    : reason || '当前任务需要你做出业务决定。';
  return decisionViewOf({
    category,
    fact,
    diagnostic: reason || null,
  });
}

export function taskWaitingOf(
  task: Task,
  chain: Chain,
  events: readonly KanbanEvent[],
  runtime: RuntimeView | null,
  chainTasks: readonly Task[] = [],
  chainProgress?: string | null,
): WaitingStepView {
  const attention = taskAttentionOf(task, events, runtime);
  const upstream = runtime?.waitingFor ?? null;
  if (task.status === 'archived') {
    return { waitingFor: '无', nextStep: '无需处理（历史记录只读）', risk: null };
  }
  if (task.status === 'done') {
    if (runtime?.stop?.code === 'rework-limit') {
      const action = runtime.actions.find(candidate => candidate.kind === 'continue');
      if (action?.kind === 'continue' && action.grantsWindow === false) {
        return {
          waitingFor: '旧返工门禁待清理',
          nextStep: '旧窗口已被合同修订取代，继续只会清理门禁，不会追加新窗口',
          risk: runtime.stop.detail || null,
        };
      }
      return {
        waitingFor: '返工窗口审批',
        nextStep: action?.target.kind === 'orchestration'
          ? '在评审卡批准新增返工窗口，系统随后生成下一轮返工'
          : '核对当前返工预算与宿主状态后再继续',
        risk: runtime.stop.detail || null,
      };
    }
    if (chainProgress === '整链完成') {
      return { waitingFor: '无（整链已完成）', nextStep: '无需操作', risk: null };
    }
    if (chainProgress) {
      const nextStep = chainProgress === '待人工验收'
        ? '等待你在链级验收面板逐项确认必验场景'
        : chainProgress === '待审批'
          ? '等待你在规格卡完成审批'
          : chainProgress === '系统收尾中'
            ? '等待系统完成收尾，无需操作'
            : chainProgress === '系统处理中'
              ? '等待系统处理，无需操作'
              : chainProgress === '待你决定'
                ? '查看链路中待你决定的事项'
                : chainProgress === '已暂停'
                  ? '按需恢复暂停的任务'
                  : '等待后续阶段推进';
      return { waitingFor: `整链：${chainProgress}`, nextStep, risk: null };
    }
    return { waitingFor: '无', nextStep: '等待后续阶段推进', risk: null };
  }
  if (runtime?.v2 && attention.kind === 'system' && !upstream) {
    if (task.status === 'blocked') {
      const available = runtime.actions.some(action => action.kind === 'disposition');
      return { waitingFor: '阻塞条件复核', risk: null, nextStep: available
        ? '条件恢复后可申请解除阻塞，系统将重新核验'
        : '当前没有可用的解除证明，请核对原始诊断和运行记录' };
    }
    if (task.status === 'interrupted') {
      if (runtime.actions.some(action => action.kind === 'rotate-session')) return {
        waitingFor: '会话已不可恢复', risk: null,
        nextStep: '人工确认后换新会话继续：原卡与依赖保持不变，旧会话记录保留',
      };
      return {
        waitingFor: '旧会话停止证明', risk: null, nextStep: runtime.actions.some(action => action.kind === 'continue')
          ? '可从原卡继续，启动前将核验旧会话已停止' : '先核对宿主运行记录和会话身份，避免重复执行',
      };
    }
  }
  if (attention.kind === 'system') {
    return {
      waitingFor: upstream ? `上游任务 ${upstream.taskId}` : '等待系统自动恢复',
      nextStep: '无需操作；系统或 Agent 会在授权内自动恢复',
      risk: null,
    };
  }
  if (attention.kind === 'paused') {
    return { waitingFor: '已按你的操作暂停', nextStep: '按需恢复执行或保持暂停', risk: null };
  }
  if (attention.kind === 'human-decision') {
    const failure = taskFailurePayloadOf(task, events);
    const category = decisionCategoryOf(
      (attention.reason || failure.reason).trim(), task.status, runtime, chain.status, failure.category, failure.failureFactCode,
    );
    return {
      waitingFor: category === 'd-revision-approval' ? '等待方法修订审批' : '等待你的决定',
      nextStep: category === 'd-revision-approval'
        ? '在拥有者主会话通过 Ask Me 对精确修订候选批准或拒绝'
        : '查看本卡事实、选项与后果后作出决定',
      risk: category !== 'unknown' && category !== 'paused'
        ? attention.reason || null : null,
    };
  }
  if (upstream) {
    return {
      waitingFor: `上游任务 ${upstream.taskId}`,
      nextStep: '等待上游恢复或解除后继续',
      risk: upstream.stop?.detail ?? null,
    };
  }
  if (chain.status === 'awaiting-human-acceptance') {
    return {
      waitingFor: '等待人工验收',
      nextStep: '在链级验收面板逐项确认必验场景',
      risk: '未通过人工验收前不会创建 W3',
    };
  }
  if (chain.status === 'planning') {
    const cardEvent = latestEventOf(events, event => event.chainId === chain.id
      && (event.kind === 'spec-card/created' || event.kind === 'spec-card/approved'));
    if (cardEvent?.kind === 'spec-card/created') {
      return { waitingFor: '等待规格审批', nextStep: '核对规格内容后批准或退回修订', risk: null };
    }
  }
  if (task.status === 'running') {
    return { waitingFor: 'Agent 执行中', nextStep: '等待当前阶段完成', risk: null };
  }
  return {
    waitingFor: '等待调度或上游交付',
    nextStep: chainProgress && chainProgress !== '进行中' ? `整链：${chainProgress}` : '等待下一阶段推进',
    risk: null,
  };
}

export function chainWaitingOf(input: ChainWaitingInput, tasks: readonly Task[] = []): WaitingStepView {
  const { chain, attention, progressLabel, blockedSummary, acceptance, audit, mergeWarnings = [], decisionRisk } = input;
  if (audit && !audit.confirmed && !audit.resolved) {
    return {
      waitingFor: '等待你确认产物归属',
      nextStep: '核对收尾审计证据后确认，解除最终汇报阻塞',
      risk: `收尾审计发现 ${audit.evidenceCount} 条待处理问题`,
    };
  }
  if (chain.status === 'completed') {
    return { waitingFor: '无（整链完成）', nextStep: '无需操作', risk: null };
  }
  if (chain.status === 'aborted') {
    return { waitingFor: '无（链路已中止）', nextStep: '无需操作', risk: null };
  }
  if (chain.status === 'awaiting-human-acceptance') {
    const mandatory = acceptance?.scenarios.filter(scenario => scenario.mandatory).length ?? 0;
    return {
      waitingFor: '等待人工验收',
      nextStep: '逐项确认必验场景后接受，或提交问题批次进入返工',
      risk: mandatory > 0 ? `${mandatory} 个必验场景未通过前不会创建 W3` : '未通过人工验收前不会创建 W3',
    };
  }
  if (chain.status === 'planning') {
    if (progressLabel === '待审批') {
      return { waitingFor: '等待规格审批', nextStep: '核对规格内容后批准或退回修订', risk: null };
    }
    return { waitingFor: '规划中', nextStep: '等待规格与计划生成', risk: null };
  }
  if (chain.status === 'awaiting-merge-confirm') {
    return {
      waitingFor: '系统收尾中',
      nextStep: '无需操作；等待系统完成合入与收尾',
      risk: mergeWarnings.length > 0 ? mergeWarnings[0]! : null,
    };
  }
  if (attention === 'system') {
    return {
      waitingFor: '等待系统自动恢复',
      nextStep: '无需操作；系统或 Agent 会在授权内自动恢复',
      risk: null,
    };
  }
  if (attention === 'human-decision') {
    return {
      waitingFor: '等待你的决定',
      nextStep: '查看本链事实、选项与后果后作出决定',
      risk: decisionRisk ?? blockedSummary ?? null,
    };
  }
  if (attention === 'paused') {
    return { waitingFor: '已暂停', nextStep: '按需恢复暂停的任务', risk: null };
  }
  if (chain.status === 'blocked') {
    return {
      waitingFor: '等待人工恢复链路',
      nextStep: '核对阻塞原因后决定是否恢复链路',
      risk: blockedSummary,
    };
  }
  const active = tasks.find(task => task.status === 'running');
  if (active) {
    return {
      waitingFor: `任务「${active.title}」执行中`,
      nextStep: '等待当前阶段完成',
      risk: null,
    };
  }
  const pending = tasks.find(task => task.status === 'blocked' || task.status === 'failed' || task.status === 'interrupted');
  if (pending) {
    return {
      waitingFor: '等待人工恢复链路',
      nextStep: '核对阻塞原因后决定是否恢复链路',
      risk: blockedSummary,
    };
  }
  return {
    waitingFor: '等待下一阶段',
    nextStep: '等待编排器推进',
    risk: null,
  };
}

function relatedIds(state: BoardState, chainId: string, selectedTaskId: string): Set<string> {
  const set = new Set<string>();
  const chainTasks = [...state.tasks.values()].filter((t) => t.chainId === chainId);
  const byId = new Map(chainTasks.map((t) => [t.id, t]));
  const childrenBy = new Map<string, string[]>();
  for (const t of chainTasks) {
    for (const p of t.parents) {
      const list = childrenBy.get(p) ?? [];
      list.push(t.id);
      childrenBy.set(p, list);
    }
  }
  if (!byId.has(selectedTaskId)) return set;
  set.add(selectedTaskId);
  let frontier = [selectedTaskId];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const id of frontier) {
      const t = byId.get(id);
      if (!t) continue;
      for (const p of t.parents) if (byId.has(p) && !set.has(p)) { set.add(p); next.push(p); }
      for (const c of childrenBy.get(id) ?? []) if (byId.has(c) && !set.has(c)) { set.add(c); next.push(c); }
    }
    frontier = next;
  }
  return set;
}

function sortRankOf(chain: Chain, tasks: Task[]): number {
  if (chain.status === 'blocked') return 0;
  if (tasks.some((t) => t.status === 'blocked' || t.status === 'failed')) return 0;
  if (chain.status === 'executing' || chain.status === 'awaiting-human-acceptance') return 1;
  if (chain.status === 'awaiting-merge-confirm') return 2;
  if (chain.status === 'planning') return 3;
  return 4;
}

/** T25/T32：纯投影 view model。UI 只消费该结果，不复制领域状态机。 */
export function deriveWorkflowBoard(
  state: BoardState,
  opts: { selectedTaskId: string | null; now: number; statusFilter?: ReadonlySet<ChainFilter> },
): ChainWorkflowView[] {
  const filter = opts.statusFilter ?? new Set<ChainFilter>();
  const views: ChainWorkflowView[] = [];
  const pendingRevisions = new Map<string, unknown[]>();
  for (const request of state.contracts?.revisionRequests.values() ?? []) {
    if (state.contracts?.recoveries.get(`revision:${request.candidate.id}`)?.step !== 'requested') continue;
    const list = pendingRevisions.get(request.taskId) ?? [];
    list.push(request.candidate);
    pendingRevisions.set(request.taskId, list);
  }
  for (const request of pendingRevisionFacts(state)) {
    if (pendingRevisions.has(request.taskId)) continue;
    pendingRevisions.set(request.taskId, [{ id: request.candidateId }]);
  }
  for (const chain of state.chains.values()) {
    const chainTasks = [...state.tasks.values()].filter((t) => t.chainId === chain.id);
    // 状态筛选：多选并集；空集合=默认视图（隐藏归档/中止链路）
    const st = chainFilterStateOf(chain, chainTasks);
    const archived = st.archived;
    const matchesFilter =
      (filter.has('executing') && st.executing) ||
      (filter.has('awaiting-merge-confirm') && st.awaitingMergeConfirm) ||
      (filter.has('blocked') && st.blocked) ||
      (filter.has('failed') && st.failed) ||
      (filter.has('completed') && st.completed);
    // D17：选中任务所在链路即使整链归档也保留在活动视图，详情只读直到返回列表后移除
    const selectedInChain = opts.selectedTaskId != null && chainTasks.some((t) => t.id === opts.selectedTaskId);
    if (selectedInChain) { /* 选中链路恒可见 */ }
    else if (filter.size > 0) { if (!matchesFilter) continue; }
    else if (archived) continue;
    const ordered = taskOrder(chainTasks, state);
    const related = opts.selectedTaskId ? relatedIds(state, chain.id, opts.selectedTaskId) : new Set<string>();
    let lastActivityAt = chain.createdAt;
    for (const ev of state.events) {
      if (ev.chainId === chain.id) lastActivityAt = Math.max(lastActivityAt, ev.at);
    }
    const auditRec = state.auditWarnings.get(chain.id);
    const closeout = closeoutViewOf(chain.id, chainTasks, state.events, chain.status === 'completed');
    const runtimeOf = (task: Task) => buildRuntimeView(state, task);
    const taskAttentions = new Map(ordered.map(task => [task.id, taskAttentionOf(task, state.events, runtimeOf(task))]));
    const chainAttention = chainAttentionKind(chain, chainTasks, state.events, runtimeOf, taskAttentions);
    const chainProgress = chainProgressLabel(chain, state.events, chainTasks, runtimeOf, taskAttentions);
    const acceptance = acceptanceViewOf(chain.id, state);
    const audit = auditRec
      ? {
          warned: true,
          confirmed: auditRec.confirmedAt !== null,
          resolved: auditRec.resolvedAt !== null,
          evidenceCount: auditRec.evidence.length,
          evidence: auditRec.evidence,
        }
      : null;
    const chainDecision = chainDecisionOf(
      chain, state.events, chainTasks, chainAttention, chainProgress, blockedSummary(chain.id, state), acceptance, audit,
      pendingRevisions, runtimeOf,
    );
    const chainWaiting = chainWaitingOf({
      chain,
      attention: chainAttention,
      progressLabel: chainProgress,
      blockedSummary: blockedSummary(chain.id, state),
      acceptance,
      audit,
      mergeWarnings: closeout.warnings,
      decisionRisk: chainDecision?.diagnostic ?? null,
    }, chainTasks);
    views.push({
      chain,
      sortRank: sortRankOf(chain, chainTasks),
      lastActivityAt,
      blockedSummary: blockedSummary(chain.id, state),
      attention: chainAttention,
      progressLabel: chainProgress,
      mergeWarnings: closeout.warnings,
      closeoutNotices: closeout.notices,
      closeoutStatus: closeout.status,
      audit,
      acceptance,
      waiting: chainWaiting,
      decision: chainDecision,
      tasks: ordered.map((task) => {
        const runtime = runtimeOf(task);
        const attention = taskAttentions.get(task.id)!;
        return {
          task,
          contractEvidence: contractEvidenceOf(task, chain, state.events),
          phase: phaseOf(task, ordered),
          statusLabel: statusLabelOf(task.status),
          attention: attention.kind,
          progressLabel: progressLabelOfAttention(attention.kind, statusLabelOf(task.status)),
          activityLabel: activityLabel(task, state, opts.now),
          // D15/D17：阻塞/失败任务优先展示阻塞原因，其余展示父依赖
          dependencyLabel: task.status === 'blocked' || task.status === 'failed'
            ? String(state.events.findLast(event => event.taskId === task.id
              && event.kind === (task.status === 'blocked' ? 'task/blocked' : 'task/failed'))?.payload['reason'] ?? blockedSummary(chain.id, state) ?? '')
            : task.parents.map((id) => state.tasks.get(id)?.title ?? id).join(', '),
          lineState: lineStateOf(task, opts.selectedTaskId),
          selected: task.id === opts.selectedTaskId,
          related: opts.selectedTaskId === task.id || related.has(task.id),
          blockInfo: blockInfoOf(task, state.events),
          runtime,
          waiting: taskWaitingOf(task, chain, state.events, runtime, chainTasks, chainProgress),
          decision: taskDecisionOf(task, state.events, attention, runtime, pendingRevisions.get(task.id)),
        };
      }),
    });
  }

  views.sort((a, b) => a.sortRank - b.sortRank || b.lastActivityAt - a.lastActivityAt);
  return views;
}
