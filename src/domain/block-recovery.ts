/**
 * One place that decides how a blocked card can be released.
 *
 * The blocked-disposition protocol is fail-closed: a human release needs a
 * proof that the condition behind the block is resolved. Every block reason
 * the service can produce therefore needs a recovery kind, otherwise the card
 * can never leave `blocked`. This module is the single source for that
 * mapping; the runtime control, the human-facing diagnosis and the failure
 * classification all read it instead of repeating their own patterns.
 */

import type { BoardState, KanbanEvent, Task } from './types.js';
import { canonicalDigest } from './execution-contract.js';
import { isReviewConclusionVoidBlockReason, LEGACY_REVIEW_CONCLUSION_BLOCK_REASON } from './runtime-review-conclusion-condition.js';

export type BlockRecoveryKind =
  | 'runtime-stale-reclaimed'
  | 'runtime-environment-continue-requested'
  | 'runtime-checklist-recheck-resolved'
  | 'runtime-review-conclusion-void'
  | 'runtime-author-disposition-release'
  | 'runtime-budget-window-release'
  | 'ocr-preflight-available'
  | 'unsupported';

const BUDGET_REASON = /^(retry-exhausted|gave_up|infra-retry-exhausted):/;
const ENVIRONMENT_ADAPTER_CODES = new Set(['runner-interrupted', 'model-unavailable']);
const UNVERIFIED_ENVIRONMENT_CODES = new Set([
  'workspace-unknown', 'target-repo-path-unresolved', 'repo-outside-workspace',
  'session-identity-unknown', 'review-tool-unavailable',
]);
const CHECKLIST_RECHECK_CODES = new Set(['checklist-rework-review-invalid', 'checklist-recheck-required']);
const GATE_BOUNCED_REASON = /gate bounced/;

/** The recovery kind of one blocked card. */
export function classifyBlockRecovery(reason: string, author: string): BlockRecoveryKind {
  if (author !== 'system') return 'runtime-author-disposition-release';
  if (reason.startsWith('stale-reclaim:')) return 'runtime-stale-reclaimed';
  if (/^(runner-interrupted|model-unavailable):/.test(reason)) return 'runtime-environment-continue-requested';
  if (/^checklist-/.test(reason)) return 'runtime-checklist-recheck-resolved';
  if (isReviewConclusionVoidBlockReason(reason)) return 'runtime-review-conclusion-void';
  // A retry or gate budget is a finite window the human may renew; the
  // release opens the next window instead of bypassing the quality gate.
  if (BUDGET_REASON.test(reason) || GATE_BOUNCED_REASON.test(reason)) return 'runtime-budget-window-release';
  return 'unsupported';
}

/** Map the signed machine code to one recovery kind; free text is legacy-only fallback. */
export function classifyRecoveryFact(
  code: string,
  reason: string,
  author: string,
): BlockRecoveryKind {
  if (author !== 'system') return 'runtime-author-disposition-release';
  if (code === 'revision-approval-required' || code === 'tdd-plan-review-required'
    || code === 'protocol-violation-exhausted') {
    return 'runtime-author-disposition-release';
  }
  if (code === 'method-revision-required') return 'runtime-review-conclusion-void';
  if (code === 'green-failure-budget-exhausted' || BUDGET_REASON.test(reason) || GATE_BOUNCED_REASON.test(reason)) {
    return 'runtime-budget-window-release';
  }
  if (ENVIRONMENT_ADAPTER_CODES.has(code)) return 'runtime-environment-continue-requested';
  if (code === 'stale-reclaim') return 'runtime-stale-reclaimed';
  if (CHECKLIST_RECHECK_CODES.has(code)) return 'runtime-checklist-recheck-resolved';
  // Legacy events have no structured code for most reasons. Keep exact
  // historical mappings behind the signed-code branch so new facts do not
  // depend on free-text inference.
  return classifyBlockRecovery(reason, author);
}

export interface PendingRevisionFact {
  candidateId: string;
  candidateDigest: string;
  chainId: string;
  taskId: string;
}

function pendingRevisionsFromEvents(events: readonly KanbanEvent[]): PendingRevisionFact[] {
  const requested = new Map<string, PendingRevisionFact>();
  for (const event of events) {
    if (event.kind === 'contract/revision-requested') {
      const candidate = event.payload['candidate'];
      if (!isPlainRecord(candidate)) continue;
      const id = candidate['id'];
      const taskId = candidate['requestingTaskId'];
      const ref = candidate['ref'];
      if (typeof id !== 'string' || !id || typeof taskId !== 'string' || taskId !== event.taskId
        || !isPlainRecord(ref) || ref['id'] !== id || typeof ref['digest'] !== 'string') continue;
      if (!requested.has(id)) {
        requested.set(id, { candidateId: id, candidateDigest: ref['digest'], chainId: event.chainId, taskId });
      }
      continue;
    }
    if (event.kind === 'contract/recovery-checkpoint') {
      const checkpoint = event.payload['checkpoint'];
      if (!isPlainRecord(checkpoint) || checkpoint['step'] === 'requested') continue;
      const requestId = checkpoint['requestId'];
      if (typeof requestId === 'string' && requestId.startsWith('revision:')) {
        requested.delete(requestId.slice('revision:'.length));
      }
    }
  }
  return [...requested.values()];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The pending D revision requests derived from the persisted event stream.
 *
 * The board wire carries events, not the full contract index, so this is the
 * one source for "this D card waits for Ask Me": the server control service
 * and the board both read it, and neither can downgrade the wait into an
 * ordinary continuation.
 */
const pendingRevisionCache = new WeakMap<readonly KanbanEvent[], { length: number; lastSeq: number; facts: PendingRevisionFact[] }>();

export function pendingRevisions(state: Pick<BoardState, 'events'>): PendingRevisionFact[] {
  const cached = pendingRevisionCache.get(state.events);
  const lastSeq = state.events.at(-1)?.seq ?? -1;
  if (cached && cached.length === state.events.length && cached.lastSeq === lastSeq) return cached.facts;
  const facts = pendingRevisionsFromEvents(state.events);
  pendingRevisionCache.set(state.events, { length: state.events.length, lastSeq, facts });
  return facts;
}

export function revisionApprovalGuidance(candidateId: string): string {
  return 'Revision ' + candidateId + ' awaits Ask Me approval in the D card session. '
    + 'Open that D card or use /resume there to show Ask Me again. Only the user can approve.';
}

export function pendingRevision(state: BoardState, task: Task): string | null {
  if (task.status !== 'blocked' || task.assignee !== 'd' || task.mode !== 'execute') return null;
  return pendingRevisions(state)
    .find(request => request.chainId === task.chainId && request.taskId === task.id)?.candidateId ?? null;
}

export function pendingRevisionFacts(
  state: Pick<BoardState, 'events'>,
  chainId?: string,
  taskId?: string,
): PendingRevisionFact[] {
  const facts = pendingRevisions(state);
  if (chainId === undefined && taskId === undefined) return facts;
  return facts.filter(request =>
    (chainId === undefined || request.chainId === chainId)
    && (taskId === undefined || request.taskId === taskId));
}


/** Locate the exact task/blocked event atomically emitted with one revision request. */
export function revisionRequestBlockEvent(state: BoardState, candidateId: string): KanbanEvent | null {
  const request = state.contracts?.revisionRequests.get(candidateId);
  if (!request) return null;
  const checkpoint = state.events.find((event) => {
    if (event.kind !== 'contract/recovery-checkpoint' || event.chainId !== request.chainId || event.taskId !== request.taskId) return false;
    const raw = event.payload['checkpoint'];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const value = raw as Record<string, unknown>;
    return value['requestId'] === `revision:${candidateId}` && value['step'] === 'requested'
      && value['taskId'] === request.taskId && value['candidateRef'] !== undefined
      && canonicalDigest(value['candidateRef']) === canonicalDigest(request.candidate.ref);
  });
  if (!checkpoint) return null;
  const block = state.events.find(event => event.seq === checkpoint.seq + 1);
  return block?.kind === 'task/blocked' && block.chainId === request.chainId && block.taskId === request.taskId ? block : null;
}

/** A recheck may be offered before its live probe succeeds. It grants no authority. */
export function recoveryAdapter(state: BoardState, task: Task, block: KanbanEvent): BlockRecoveryKind {
  if (pendingRevision(state, task)) return 'unsupported';
  const fact = block.payload['failureFact'];
  const record = fact && typeof fact === 'object' && !Array.isArray(fact)
    ? fact as Record<string, unknown> : null;
  const code = typeof record?.['code'] === 'string' ? record['code'] : '';
  const kind = record && typeof code === 'string' && code
    ? classifyRecoveryFact(code, String(block.payload['reason'] ?? ''), block.author)
    : classifyBlockRecovery(String(block.payload['reason'] ?? ''), block.author);
  const epoch = block.payload.blockEpoch as { identity?: unknown } | undefined;
  if (kind === 'runtime-stale-reclaimed' && !epoch?.identity) return 'unsupported';
  if (kind !== 'unsupported' || task.assignee !== 'dt' || task.mode !== 'review-impl') return kind;
  const ended = state.events.findLast(event => event.seq === block.seq - 1);
  const failure = ended?.payload.failure as { blocker?: { kind?: string } } | undefined;
  return ended?.kind === 'runtime/attempt-ended' && ended.taskId === task.id && ended.chainId === task.chainId
    && ended.author === 'system' && failure?.blocker?.kind === 'ocr-preflight-unavailable'
    ? 'ocr-preflight-available' : 'unsupported';
}

export interface BlockDiagnosis {
  category: string;
  owner: string;
}

/** The human-facing category and owner of one blocked card. */
export function classifyBlockDiagnosis(reason: string): BlockDiagnosis {
  if (UNVERIFIED_ENVIRONMENT_CODES.has(reason.split(':', 1)[0]!) || /^target-repo-/.test(reason)) {
    return { category: 'environment', owner: 'human-env' };
  }
  if (/^review-conclusion-void:/.test(reason)) return { category: 'correctable-exhausted', owner: 'agent' };
  if (reason === 'waived-rework-closed') return { category: 'plan-revision-required', owner: 'human-decision' };
  if (/^tdd-plan-review-required:|^contract-v2 method-revision-required:|^contract-v2 green-failure-budget-exhausted/.test(reason)) {
    return { category: 'plan-revision-required', owner: 'human-decision' };
  }
  if (/^(retry-exhausted|gave_up|infra-retry-exhausted):/.test(reason) || GATE_BOUNCED_REASON.test(reason)) {
    return { category: 'guard-exhausted', owner: 'human-decision' };
  }
  if (/^(model-unavailable|workspace-unknown|target-repo-|review-tool-unavailable|runner-interrupted):/.test(reason)
    || /^kb-(unreachable|insufficient)/.test(reason)) {
    return { category: 'environment', owner: 'human-env' };
  }
  if (/^(delivery required|D delivery invalid|delegation invalid|PT pass advice not transferred|checklist|checklist_contract|review evidence required|publication receipt invalid|contract-v2 (correctable|needs-evidence))/.test(reason)) {
    return { category: 'correctable-exhausted', owner: 'agent' };
  }
  return { category: 'unknown', owner: 'unknown' };
}
