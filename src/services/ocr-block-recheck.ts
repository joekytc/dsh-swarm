import { isAbsolute } from 'node:path';
import type { EventStore } from '../domain/event-store.js';
import type { BoardState } from '../domain/types.js';
import { canonicalDigest } from '../domain/execution-contract.js';
import { project } from '../domain/projection.js';
import { runtimeAttemptKey, runtimeTargetKey, validateRuntimeIdentity } from '../domain/runtime-execution.js';
import type { RuntimeIdentity } from '../domain/runtime-execution.js';
import { resolveTargetRepoDir } from '../dispatcher/target-repo.js';
import { probeOcr } from './ocr-cli.js';

export interface OcrBlockBinding {
  identity: RuntimeIdentity;
  endedSeq: number;
  blockedSeq: number;
  cwd: string;
  /** Digest of the persisted inputs used to derive this binding. */
  factsDigest: string;
}

export type OcrBlockRecheckResult =
  | { ok: true; binding: OcrBlockBinding; probe: Awaited<ReturnType<typeof probeOcr>> }
  | { ok: false; code: 'invalid-block' | 'cwd-mismatch' | 'stale' | 'ocr-unavailable'; probe?: Awaited<ReturnType<typeof probeOcr>> };

type Candidate = { binding: OcrBlockBinding } | { code: 'invalid-block' | 'cwd-mismatch' };

function candidate(state: BoardState, taskId: string): Candidate {
  const task = state.tasks.get(taskId);
  const chain = task && state.chains.get(task.chainId);
  if (!task || !chain || chain.executionContractVersion !== 2 || task.status !== 'blocked'
    || task.assignee !== 'dt' || task.mode !== 'review-impl'
    || state.runtime.adoptedChains.get(chain.id)?.deliveryAnchorVersion !== 1) return { code: 'invalid-block' };
  const blockIndex = state.events.findLastIndex(event => event.kind === 'task/blocked' && event.taskId === task.id);
  const block = state.events[blockIndex];
  const ended = state.events[blockIndex - 1];
  if (!block || !ended || block.author !== 'system' || ended.author !== 'system'
    || block.chainId !== chain.id || ended.chainId !== chain.id || ended.taskId !== task.id
    || ended.kind !== 'runtime/attempt-ended' || ended.seq + 1 !== block.seq) return { code: 'invalid-block' };
  let identity: RuntimeIdentity;
  try { identity = validateRuntimeIdentity(ended.payload['identity']); } catch { return { code: 'invalid-block' }; }
  if (identity.target.kind !== 'task' || identity.target.chainId !== chain.id || identity.target.taskId !== task.id) return { code: 'invalid-block' };
  const current = state.runtime.currentByTarget.get(runtimeTargetKey(identity.target));
  const attempt = state.runtime.attempts.get(runtimeAttemptKey(identity));
  const failure = ended.payload['failure'] as Record<string, unknown> | null;
  const blocker = failure?.['blocker'] as Record<string, unknown> | undefined;
  if (!current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId
    || !attempt || attempt.status !== 'settled' || attempt.outcome !== 'failure'
    || ended.payload['outcome'] !== 'failure' || failure?.['code'] !== 'real-blocker'
    || failure['category'] !== 'environment-unavailable' || blocker?.['kind'] !== 'ocr-preflight-unavailable'
    || typeof blocker['cwd'] !== 'string' || !isAbsolute(blocker['cwd'])) return { code: 'invalid-block' };
  const parent = (task.parents ?? []).map(id => state.tasks.get(id))
    .find(item => item?.assignee === 'd' && item.mode === 'execute');
  const target = parent ? resolveTargetRepoDir(parent, state) : null;
  const cwd = target?.kind === 'resolved' ? target.repoDir : chain.workspaceDir;
  if (!cwd || !isAbsolute(cwd) || cwd !== blocker['cwd']) return { code: 'cwd-mismatch' };
  const card = chain.specCardId ? state.specCards.get(chain.specCardId) : null;
  const factsDigest = canonicalDigest({ task, chain, parent: parent ?? null, card: card ?? null, ended, block, current, attempt, cwd });
  return { binding: { identity, endedSeq: ended.seq, blockedSeq: block.seq, cwd, factsDigest } };
}

/** Recompute against the transaction's current projected state before using the evidence. */
export function matchesOcrBlockBinding(state: BoardState, binding: OcrBlockBinding): boolean {
  try {
    if (binding.identity.target.kind !== 'task') return false;
    const current = candidate(state, binding.identity.target.taskId);
    return 'binding' in current && canonicalDigest(current.binding) === canonicalDigest(binding);
  } catch { return false; }
}

/** A successful probe proves only that the selected executable responded at that time.
 * The caller must first authenticate the human action and must revalidate the binding
 * within its serialized commit; this result does not prove host quiescence or authorization. */
export async function recheckOcrBlock(store: Pick<EventStore, 'readAllSync'>, taskId: string): Promise<OcrBlockRecheckResult> {
  let before: Candidate;
  try { before = candidate(project(store.readAllSync()), taskId); } catch { return { ok: false, code: 'invalid-block' }; }
  if ('code' in before) return { ok: false, code: before.code };
  const probe = await probeOcr({ cwd: before.binding.cwd });
  let after: Candidate;
  try { after = candidate(project(store.readAllSync()), taskId); } catch { return { ok: false, code: 'stale', probe }; }
  if ('code' in after || after.binding.factsDigest !== before.binding.factsDigest) return { ok: false, code: 'stale', probe };
  if (!probe.installed) return { ok: false, code: 'ocr-unavailable', probe };
  return { ok: true, binding: before.binding, probe };
}
