import type { Context } from '@deepseek-ai/cordis';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import type { KanbanProvider } from './kanban-provider.js';
import { awaitUntilAbort, type UserQuestionsLike } from './tdd-plan-confirmation.js';
import { canonicalDigest, type ApprovalReceipt, type ContractArtifactStore } from '../domain/execution-contract.js';
import { runtimeControlFor } from './runtime-control.js';
import type { RuntimeQuiescenceHost } from './runtime-host-quiescence.js';
import { randomUUID } from 'node:crypto';
import { isRunnerOnlyAmendment } from '../domain/revision-candidate.js';
import { createContractRecovery } from './contract-recovery.js';
import { createContractRecoveryPorts } from './contract-recovery-ports.js';

interface RevisionExec { agent: unknown; signal?: AbortSignal }

export type RevisionPresentationResult =
  | {
    ok: true; candidateId: string; taskId: string; chainId: string;
    receipt: ApprovalReceipt;
    /** True when this presentation created the receipt; false when reusing an already persisted one. */
    needsPrepare: boolean;
  }
  | { ok: false; code: string; guidance?: string };

export interface RevisionReviewer {
  (candidateId: string, exec: RevisionExec, isCurrent?: () => boolean): Promise<JsonValue>;
  present(candidateId: string, exec: RevisionExec, isCurrent?: () => boolean): Promise<RevisionPresentationResult>;
  apply(candidateId: string, presentation: Extract<RevisionPresentationResult, { ok: true }>, exec: RevisionExec, isCurrent?: () => boolean): Promise<JsonValue>;
}

/**
 * Both entry points use the same archived proposal, human answer and recovery checks.
 *
 * `present` only validates and collects the human answer; `apply` performs the
 * host quiescence, snapshot check and resume. Splitting them lets the D card
 * ask while its requesting turn is still active (Mira only renders
 * user-questions during an active turn and clears them on turn end) and apply
 * the answer once that turn has ended.
 */
export function createRevisionApproval(ctx: Context, provider: KanbanProvider, artifacts?: ContractArtifactStore): RevisionReviewer {
  const service = provider.service;
  const active = new Set<string>();

  const presentInternal = async (candidateId: string, exec: RevisionExec, isCurrent: () => boolean): Promise<RevisionPresentationResult> => {
    const userQuestions = ctx.get('userQuestions') as UserQuestionsLike | undefined;
    if (!artifacts || typeof userQuestions?.ask !== 'function') {
      return { ok: false, code: 'approval-unavailable', guidance: 'Keep D blocked: the persisted artifact store and Host userQuestions service are required.' };
    }
    if (exec.signal?.aborted) return { ok: false, code: 'cancelled', guidance: 'Keep D blocked; no approval was recorded.' };

    const initial = service.snapshotSync();
    const storedRequest = initial.contracts?.revisionRequests.get(candidateId);
    const requestedCandidate = storedRequest?.candidate;
    const task = storedRequest ? initial.tasks.get(storedRequest.taskId) : undefined;
    if (!storedRequest || !requestedCandidate || !task
      || task.chainId !== storedRequest.chainId || task.assignee !== 'd' || task.mode !== 'execute') {
      return { ok: false, code: 'revision-request-unavailable', guidance: 'Keep D blocked; reload the exact persisted D revision request.' };
    }
    const ports = createContractRecoveryPorts({
      kanban: service, chainId: storedRequest.chainId, taskId: storedRequest.taskId, role: 'user',
    });
    const snapshot = await ports.load();
    const matchingReceipts = [...snapshot.approvals.values()].filter(receipt =>
      receipt.context.kind === 'amendment'
      && receipt.context.chainId === storedRequest.chainId
      && receipt.context.taskId === storedRequest.taskId
      && receipt.candidateDigest === requestedCandidate.ref.digest);
    if (matchingReceipts.length > 1) {
      return { ok: false, code: 'multiple-candidate-approvals', guidance: 'Keep D stopped; reconcile duplicate approval receipts before resuming.' };
    }
    const existing = matchingReceipts[0] ?? null;
    if (existing && snapshot.consumedApprovals.get(existing.id) !== canonicalDigest(existing)) {
      return { ok: false, code: 'approval-not-consumed', guidance: 'Keep D stopped; reconcile the persisted approval receipt before recovery.' };
    }
    if (existing) {
      return {
        ok: true, candidateId, taskId: storedRequest.taskId, chainId: storedRequest.chainId,
        receipt: existing, needsPrepare: false,
      };
    }

    const checkpoint = snapshot.checkpoints.get(`revision:${candidateId}`);
    if (checkpoint?.step !== 'requested' || task.status !== 'blocked') {
      return { ok: false, code: 'revision-not-awaiting-approval', guidance: 'Keep D stopped; only the exact blocked request can receive a new approval.' };
    }
    const amendment = await ports.resolveAmendment(requestedCandidate);
    const currentPolicy = initial.contracts?.policies.get(`${storedRequest.oldRefs.policyRef.id}:${storedRequest.oldRefs.policyRef.revision}`);
    const currentPlan = initial.contracts?.plans.get(`${storedRequest.oldRefs.planRef.id}:${storedRequest.oldRefs.planRef.revision}`);
    const archived = await service.readRevisionCandidateContent(requestedCandidate);
    const envelope = archived && typeof archived === 'object' && !Array.isArray(archived)
      ? archived as Record<string, unknown> : null;
    const envelopeKeys = envelope ? Object.keys(envelope).sort().join(',') : '';
    if (!amendment || !currentPolicy || !currentPlan || !envelope
      || envelopeKeys !== 'candidate,failureEvidence,impact,reason'
      || ['failureEvidence', 'impact', 'reason'].some(key => typeof envelope[key] !== 'string' || !(envelope[key] as string).trim())) {
      return { ok: false, code: 'candidate-amendment-invalid', guidance: 'Keep D blocked; restore and validate the complete archived candidate and current contract objects.' };
    }
    if (isRunnerOnlyAmendment(currentPolicy, currentPlan.body, amendment.policy, amendment.plan.body)) {
      return {
        ok: false,
        code: 'runner-only-amendment-not-required',
        guidance: 'Runner or command changes do not need Ask Me approval. Use the source-backed project method path, or preserve evidence and continue through a runtime interruption if no supported method exists.',
      };
    }
    const presentation = {
      chainId: storedRequest.chainId,
      task: { id: task.id, title: task.title, status: task.status },
      candidateId,
      candidateDigest: requestedCandidate.ref.digest,
      codeDigest: requestedCandidate.codeDigest,
      previous: { policy: currentPolicy, plan: currentPlan },
      proposed: {
        failureEvidence: envelope.failureEvidence,
        reason: envelope.reason,
        impact: envelope.impact,
        policy: amendment.policy,
        plan: amendment.plan,
      },
    };
    const controller = new AbortController();
    const cancel = () => controller.abort(exec.signal?.reason);
    exec.signal?.addEventListener('abort', cancel, { once: true });
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let receipt: ApprovalReceipt | null = null;
    try {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error('TDD revision approval timed out'));
      }, 120_000);
      if (!isCurrent() || exec.signal?.aborted) return { ok: false, code: 'cancelled' };
      const response = await awaitUntilAbort(userQuestions.ask({ agent: exec.agent, signal: controller.signal, questions: [{
        id: 'tdd-revision-approval',
        header: 'D 目标/权限变更确认',
        question: [task.title, '原因：' + envelope.reason, '影响：' + envelope.impact,
          '是否批准下方变更并继续原 D 卡？拒绝、取消或超时后可在本卡用 /resume 重新查看。'].join('\n'),
        detail: JSON.stringify(presentation, null, 2),
        intent: { kind: 'approval', approve: '批准变更并继续原 D 卡', reject: '拒绝并保持原卡阻塞' },
        options: [{ label: '批准变更并继续原 D 卡' }, { label: '拒绝并保持原卡阻塞' }],
      }] }), controller.signal);
      if (controller.signal.aborted || !isCurrent()) {
        return { ok: false, code: timedOut ? 'approval-timeout' : 'cancelled', guidance: 'D remains blocked; no approval was recorded.' };
      }
      const answers = response?.answers;
      if (!Array.isArray(answers) || answers.length !== 1 || answers[0]?.id !== 'tdd-revision-approval'
        || !Array.isArray(answers[0]?.selected) || answers[0].selected.length !== 1 || answers[0].custom !== undefined) {
        return { ok: false, code: 'invalid-answer', guidance: 'D remains blocked; no approval was recorded.' };
      }
      if (answers[0].selected[0] === '拒绝并保持原卡阻塞') {
        return { ok: false, code: 'declined', guidance: 'D remains blocked; no approval was recorded.' };
      }
      if (answers[0].selected[0] !== '批准变更并继续原 D 卡') {
        return { ok: false, code: 'invalid-answer', guidance: 'D remains blocked; no approval was recorded.' };
      }
      receipt = {
        id: randomUUID(), requestId: `revision:${candidateId}`,
        candidateDigest: requestedCandidate.ref.digest,
        context: {
          kind: 'amendment', chainId: storedRequest.chainId, taskId: storedRequest.taskId,
          policyRef: structuredClone(storedRequest.oldRefs.policyRef),
          planRef: structuredClone(storedRequest.oldRefs.planRef),
          codeDigest: storedRequest.codeDigest,
        },
        decision: 'approved', source: 'userQuestions', answeredAt: Date.now(),
      };
    } catch {
      return { ok: false, code: timedOut ? 'approval-timeout' : 'approval-unavailable', guidance: 'D remains blocked; no approval was recorded.' };
    } finally {
      if (timer) clearTimeout(timer);
      exec.signal?.removeEventListener('abort', cancel);
    }
    if (!receipt || controller.signal.aborted) {
      return { ok: false, code: timedOut ? 'approval-timeout' : 'cancelled', guidance: 'D remains blocked; no approval was recorded.' };
    }
    return {
      ok: true, candidateId, taskId: storedRequest.taskId, chainId: storedRequest.chainId,
      receipt, needsPrepare: true,
    };
  };

  const applyInternal = async (
    candidateId: string,
    presentation: Extract<RevisionPresentationResult, { ok: true }>,
    exec: RevisionExec,
    isCurrent: () => boolean,
  ): Promise<JsonValue> => {
    if (!isCurrent() || exec.signal?.aborted) return { ok: false, code: 'cancelled' } as unknown as JsonValue;
    const latestState = service.snapshotSync();
    const storedRequest = latestState.contracts?.revisionRequests.get(candidateId);
    const task = storedRequest ? latestState.tasks.get(storedRequest.taskId) : undefined;
    if (!storedRequest || !task) {
      return { ok: false, code: 'revision-request-unavailable', guidance: 'Keep D blocked; reload the exact persisted D revision request.' } as unknown as JsonValue;
    }
    let recovery = createContractRecovery(createContractRecoveryPorts({
      kanban: service, chainId: storedRequest.chainId, taskId: storedRequest.taskId, role: 'user',
    }));
    if (presentation.needsPrepare) {
      const host: RuntimeQuiescenceHost = {
        agents: ctx.get('agents') as RuntimeQuiescenceHost['agents'],
        terminals: ctx.get('terminals') as RuntimeQuiescenceHost['terminals'],
        jobs: ctx.get('jobs') as RuntimeQuiescenceHost['jobs'],
        subagents: ctx.get('subagents') as RuntimeQuiescenceHost['subagents'],
      };
      const prepared = await runtimeControlFor(service).prepareRevisionApproval(candidateId, presentation.receipt, host);
      if (!prepared.ok) {
        return {
          ok: false, candidateId, taskId: storedRequest.taskId,
          approvalPersisted: false,
          code: `revision-${prepared.code}`,
          guidance: `The exact Ask Me decision was not applied. D remains blocked. ${prepared.detail}`,
        } as unknown as JsonValue;
      }
      const refreshed = service.snapshotSync();
      const latestRunEvent = refreshed.events.findLast(event => event.taskId === task.id
        && (event.kind === 'contract/run-recorded' || event.kind === 'contract/run-reconciled'));
      const latestRunValue = latestRunEvent?.payload['run'];
      const latestRunId = latestRunValue && typeof latestRunValue === 'object' && !Array.isArray(latestRunValue)
        ? (latestRunValue as { id?: unknown }).id : undefined;
      const latestRun = typeof latestRunId === 'string' ? refreshed.contracts?.runs.get(latestRunId) : undefined;
      if (!latestRun || latestRun.after.inputDigest !== storedRequest.codeDigest
        || typeof provider.contractExecutionForTool !== 'function') {
        return {
          ok: false, candidateId, taskId: task.id, approvalPersisted: false,
          code: 'revision-code-stale',
          guidance: 'D remains blocked: the recorded revision snapshot or its production verifier is unavailable.',
        } as unknown as JsonValue;
      }
      let snapshotMatches = false;
      try {
        const execution = await provider.contractExecutionForTool({
          taskId: task.id, sessionId: task.sessionId,
          agentCwd: latestRun.after.worktreeDir, action: 'red-capture',
        });
        try {
          snapshotMatches = await execution.verifyRevisionSnapshot(latestRun);
        } finally {
          await execution.dispose();
        }
      } catch {
        snapshotMatches = false;
      }
      if (!snapshotMatches || exec.signal?.aborted) {
        return {
          ok: false, candidateId, taskId: task.id, approvalPersisted: false,
          code: exec.signal?.aborted ? 'cancelled' : 'revision-code-stale',
          guidance: 'D remains blocked: the anchored worktree or its recorded inputs changed before approval could be applied.',
        } as unknown as JsonValue;
      }
      const approvedPorts = createContractRecoveryPorts({
        kanban: service, chainId: storedRequest.chainId, taskId: storedRequest.taskId, role: 'user',
        runtimeDispositionControl: prepared.control,
      });
      recovery = createContractRecovery(approvedPorts);
    }

    if (!isCurrent() || exec.signal?.aborted) return { ok: false, code: 'cancelled' } as unknown as JsonValue;
    const result = await recovery.approveAndResume(candidateId, presentation.receipt, exec.signal);
    const latest = service.snapshotSync().contracts;
    const persistedReceipt = [...(latest?.approvals.values() ?? [])].find(value => value.id === presentation.receipt.id);
    const approvalPersisted = !!persistedReceipt
      && latest?.consumedApprovals.get(persistedReceipt.id) === canonicalDigest(persistedReceipt);
    if (!result.ok && result.code === 'activation-pending' && approvalPersisted) {
      return {
        ok: true, candidateId, taskId: storedRequest.taskId,
        approvalPersisted: true, activation: 'pending',
        guidance: 'The exact approval is durable and D is ready; wait for the dispatcher claim. Re-running this tool will reuse the stored receipt without asking again.',
      } as unknown as JsonValue;
    }
    if (result.ok) {
      return {
        ok: true, candidateId, taskId: storedRequest.taskId,
        approvalPersisted: true, activation: result.value.step,
        guidance: result.value.step === 'activated'
          ? 'The persisted approval and exact D claim are confirmed.'
          : 'The approval is persisted; D remains queued until the dispatcher claim is observed.',
      } as unknown as JsonValue;
    }
    return {
      ok: false, candidateId, taskId: storedRequest.taskId,
      approvalPersisted, code: result.code, guidance: result.nextAction,
    } as unknown as JsonValue;
  };

  const review = (async (candidateId: string, exec: RevisionExec, isCurrent: () => boolean = () => true): Promise<JsonValue> => {
    if (active.has(candidateId)) return { ok: false, code: 'approval-in-progress' } as unknown as JsonValue;
    active.add(candidateId);
    try {
      const presented = await presentInternal(candidateId, exec, isCurrent);
      if (!presented.ok) return presented as unknown as JsonValue;
      return await applyInternal(candidateId, presented, exec, isCurrent);
    } finally {
      active.delete(candidateId);
    }
  }) as RevisionReviewer;

  review.present = async (candidateId, exec, isCurrent = () => true) => {
    if (active.has(candidateId)) return { ok: false, code: 'approval-in-progress' };
    active.add(candidateId);
    try {
      return await presentInternal(candidateId, exec, isCurrent);
    } finally {
      active.delete(candidateId);
    }
  };
  review.apply = applyInternal;
  return review;
}
