// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { KanbanBoard } from '../../client/KanbanBoard.js';
import { BoardCard } from '../../client/BoardCard.js';
import { createBoardStore } from '../../client/board-store.js';
import { deriveWorkflowBoard } from '../../client/workflow-model.js';
import type { BoardClientSnapshot } from '../../client/board-store.js';
import type { BoardState, KanbanEvent } from '../../src/domain/types.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import type { GreenFailureEntry, RunAssessment, RunRecord } from '../../src/domain/execution-contract.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { runtimeTargetKey } from '../../src/domain/runtime-execution.js';
import { workflowFixture } from './workflow-fixtures.js';
import {
  contractReviewEvent, reviewFailureFacts, reviewTask, taskCreatedEvent,
} from '../helpers/contract-review-flow-fixture.js';

function snapshot(over: Partial<BoardClientSnapshot> = {}): BoardClientSnapshot {
  return { board: workflowFixture(), lastSeq: 9, connection: 'ready', lastSuccessAt: 1, error: null, actionError: null, ...over };
}

const contractRef = (id: string) => ({ id, revision: 1, digest: 'a'.repeat(64) });
const runArtifact = {
  path: '.contract/runs/run-1.stdout', sha256: 'b'.repeat(64), mediaType: 'text/plain', complete: true,
};

function persistedContractEvent(
  seq: number,
  kind: string,
  values: Record<string, unknown>,
  taskId: string | null = null,
): KanbanEvent {
  return {
    seq, chainId: 'ch_running', taskId, kind: kind as KanbanEvent['kind'],
    payload: { chainId: 'ch_running', ...values }, author: 'system', at: seq,
  };
}

function planAdopted(seq: number, budgetSnapshot: Record<string, number>): KanbanEvent {
  const planRef = contractRef('plan-v2');
  return persistedContractEvent(seq, 'contract/plan-adopted', {
    planRef, expectedPolicyRef: contractRef('policy-v2'), expectedPlanRef: null,
    basisRefs: ['approval-plan-v2'], budgetSnapshot,
    obligationBindings: Object.keys(budgetSnapshot).map((id) => ({
      itemId: `item-${id}`, obligationIds: [id], basisRefs: [`plan-source-${id}`],
    })),
  });
}

function runRecord(process: RunRecord['process'] = {
  exitCode: 1, signal: null, timedOut: false, aborted: false, infrastructureError: null,
}): RunRecord {
  const code = {
    repo: { repoDir: '/repo', commonGitDir: '/repo/.git', baselineSha: 'c'.repeat(40), targetBranch: 'feature/ui' },
    worktreeDir: '/repo/.worktrees/ui', branch: 'feature/ui', headSha: 'c'.repeat(40),
    inputs: [{ path: '.contract/snapshots/source.txt', sha256: 'f'.repeat(64), mediaType: 'text/plain', complete: true }],
    inputCoverage: 'complete' as const,
  };
  const codeState = { ...code, inputDigest: canonicalDigest({
    repo: code.repo, worktreeDir: code.worktreeDir, branch: code.branch,
    inputs: code.inputs, inputCoverage: code.inputCoverage,
  }) };
  return {
    id: 'run-1', requestId: 'request-1', chainId: 'ch_running', taskId: 't_d', sessionId: 'kbn-t_d',
    policyRef: contractRef('policy-v2'), planRef: contractRef('plan-v2'), itemId: 'item-obligation-a',
    obligationIds: ['obligation-a'], origin: 'd-gate', argv: ['node', '--test'], cwd: '.',
    before: codeState, after: codeState, startedAt: 10, endedAt: 20, process,
    stdout: runArtifact, stderr: { ...runArtifact, path: '.contract/runs/run-1.stderr', sha256: 'e'.repeat(64) },
  };
}

function runAssessment(category: RunAssessment['category']): RunAssessment {
  return {
    id: 'assessment-1', runId: 'run-1', category, producer: 'system-adapter',
    failureObligationIds: category === 'true-test-failure' ? ['obligation-a'] : [],
    authorTaskId: null, authorSessionId: 'kbn-t_d', caseCount: 1, observedFiles: ['tests/example.test.ts'],
    evidenceRefs: [{ id: 'stdout-run-1', artifact: runArtifact }], explanation: `persisted ${category} assessment`,
  };
}

function failureLedgerEvent(
  seq: number,
  overrides: Partial<GreenFailureEntry> = {},
  taskId: string | null = 't_d',
): KanbanEvent {
  const entry: GreenFailureEntry = {
    id: 'debit-1', chainId: 'ch_running', obligationId: 'obligation-a', runId: 'run-1',
    action: 'debit', debitId: null, assessmentId: 'assessment-1', basisRefs: ['stdout-run-1'], correctionApprovalId: null,
    ...overrides,
  };
  return persistedContractEvent(seq, 'contract/failure-ledger-recorded', { entry }, taskId);
}

function runIntent(run: RunRecord, selectedFiles = ['tests/example.test.ts']) {
  const request = {
    requestId: run.requestId, chainId: run.chainId, taskId: run.taskId, itemId: run.itemId,
    origin: run.origin, expectedPolicyRef: run.policyRef, expectedPlanRef: run.planRef, selectedFiles,
  };
  const resolved = {
    request, argv: run.argv, cwd: run.cwd, command: run.argv.join(' '), sourceArtifacts: [], selectedFiles,
    environmentRef: run.stdout,
  };
  return { request: resolved, before: run.before, requestedAt: 1, effectiveTimeoutMs: 5_000 };
}

function runRequestedEvent(seq: number, run: RunRecord, selectedFiles?: string[]): KanbanEvent {
  return persistedContractEvent(seq, 'contract/run-requested', runIntent(run, selectedFiles), run.taskId);
}

function runCheckpointEvent(
  seq: number,
  run: RunRecord,
  state: 'requested' | 'running' | 'interrupted',
  selectedFiles?: string[],
): KanbanEvent {
  return persistedContractEvent(seq, 'contract/run-checkpoint', {
    pending: { ...runIntent(run, selectedFiles), state },
  }, run.taskId);
}

function exactReviewTerminal(
  seq: number,
  kind: 'review/passed' | 'review/failed',
  reviewTaskId: string,
  targetTaskId: string,
): KanbanEvent {
  return {
    seq, chainId: 'ch_running', taskId: reviewTaskId, kind,
    payload: { reviewTaskId, targetTaskId, evidence: { verdict: kind === 'review/passed' ? 'pass' : 'fail', issues: [] } },
    author: 'system', at: seq,
  };
}

function acceptedReviewFacts(
  role: 'pt' | 'dt',
  reviewTaskId: string,
  targetTaskId: string,
  seq: number,
): KanbanEvent[] {
  const target = reviewTask({
    id: targetTaskId, chainId: 'ch_running', assignee: role === 'pt' ? 'p' : 'd',
    mode: role === 'pt' ? 'openspec' : 'execute',
  });
  const reviewer = reviewTask({
    id: reviewTaskId, chainId: 'ch_running', assignee: role,
    mode: role === 'pt' ? 'review-plan' : 'review-impl', parents: [targetTaskId],
  });
  return [
    taskCreatedEvent(target, seq),
    taskCreatedEvent(reviewer, seq + 1),
    exactReviewTerminal(seq + 2, 'review/passed', reviewTaskId, targetTaskId),
    contractReviewEvent(role, 'accepted', reviewTaskId, { chainId: 'ch_running', targetTaskId, seq: seq + 3 }),
  ];
}

function acceptedReviewReworkFacts(
  role: 'pt' | 'dt',
  reviewTaskId: string,
  targetTaskId: string,
  targetRootTaskId: string,
  seq: number,
): KanbanEvent[] {
  const targetAssignee = role === 'pt' ? 'p' : 'd';
  const targetMode = role === 'pt' ? 'openspec' : 'execute';
  const root = reviewTask({ id: targetRootTaskId, chainId: 'ch_running', assignee: targetAssignee, mode: targetMode });
  const target = reviewTask({
    id: targetTaskId, chainId: 'ch_running', assignee: targetAssignee, mode: targetMode,
    reworkOfTaskId: targetRootTaskId,
  });
  const reviewer = reviewTask({
    id: reviewTaskId, chainId: 'ch_running', assignee: role,
    mode: role === 'pt' ? 'review-plan' : 'review-impl', parents: [targetTaskId],
  });
  return [
    taskCreatedEvent(root, seq),
    taskCreatedEvent(target, seq + 1),
    taskCreatedEvent(reviewer, seq + 2),
    exactReviewTerminal(seq + 3, 'review/passed', reviewTaskId, targetRootTaskId),
    contractReviewEvent(role, 'accepted', reviewTaskId, { chainId: 'ch_running', targetTaskId, seq: seq + 4 }),
  ];
}

function persistFailure(fixture: BoardState, seq = 11, run = runRecord()): void {
  fixture.events.push(runRequestedEvent(seq, run));
  fixture.events.push(runCheckpointEvent(seq + 1, run, 'running'));
  fixture.events.push(persistedContractEvent(seq + 2, 'contract/run-recorded', { run }, 't_d'));
  fixture.events.push(persistedContractEvent(seq + 3, 'contract/run-assessed', { assessment: runAssessment('true-test-failure') }));
  fixture.events.push(failureLedgerEvent(seq + 4));
}

function mutateResolvedRunRequests(
  fixture: BoardState,
  update: (resolved: Record<string, unknown>) => void,
): void {
  for (const event of fixture.events) {
    if (event.kind === 'contract/run-requested') {
      update(event.payload['request'] as Record<string, unknown>);
    } else if (event.kind === 'contract/run-checkpoint') {
      const pending = event.payload['pending'] as Record<string, unknown>;
      update(pending['request'] as Record<string, unknown>);
    }
  }
}

function refreshCodeStateInputDigest(codeState: Record<string, unknown>): void {
  codeState['inputDigest'] = canonicalDigest({
    repo: codeState['repo'], worktreeDir: codeState['worktreeDir'], branch: codeState['branch'],
    inputs: codeState['inputs'], inputCoverage: codeState['inputCoverage'],
  });
}

function cardView(fixture: ReturnType<typeof workflowFixture>, taskId = 't_d') {
  return deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 })
    .flatMap((chainView) => chainView.tasks).find((taskView) => taskView.task.id === taskId)!;
}

describe('KanbanBoard', () => {
  it('shows v2 execution and acceptance as unknown when persisted evidence is absent', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    const view = deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 })
      .flatMap((chainView) => chainView.tasks).find((taskView) => taskView.task.id === 't_d')!;

    render(<BoardCard view={view} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN运行：未知 / 阻塞')).toBeTruthy();
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();

    history.replaceState({ kanbanTaskId: 't_d' }, '');
    render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={async () => ({})} />);
    expect(screen.getByText('验收结果：未知（ReviewResult 内容未读取）')).toBeTruthy();
    expect(screen.queryByText(/验收通过|测试通过/)).toBeNull();
  });

  it('uses a persisted requested checkpoint for not-run and a unique frozen budget for 0/5', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    const run = { ...runRecord(), requestId: 'request-pending' };
    fixture.events.push(runRequestedEvent(11, run));
    fixture.events.push(runCheckpointEvent(12, run, 'requested'));
    const view = cardView(fixture);

    render(<BoardCard view={view} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN运行：未执行')).toBeTruthy();
    expect(screen.getByText('D GREEN失败：0/5')).toBeTruthy();
  });

  it('does not keep a requested status when a later run-recorded event is malformed', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    const run = runRecord();
    fixture.events.push(runRequestedEvent(11, run));
    fixture.events.push(runCheckpointEvent(12, run, 'requested'));
    fixture.events.push(persistedContractEvent(13, 'contract/run-recorded', {
      run: { id: 'run-1', chainId: 'ch_running', taskId: 't_d', requestId: 'request-1', origin: 'd-gate' },
    }, 't_d'));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN运行：未知 / 阻塞')).toBeTruthy();
    expect(screen.queryByText('D GREEN运行：未执行')).toBeNull();
  });

  it('rejects a requestId checkpoint rollback from running to requested', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    const run = runRecord();
    fixture.events.push(runRequestedEvent(11, run));
    fixture.events.push(runCheckpointEvent(12, run, 'running'));
    fixture.events.push(runCheckpointEvent(13, run, 'requested'));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN运行：未知 / 阻塞')).toBeTruthy();
    expect(screen.queryByText('D GREEN运行：未执行')).toBeNull();
  });

  it('rejects changed checkpoint contents under the same requestId', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    const run = runRecord();
    fixture.events.push(runRequestedEvent(11, run));
    fixture.events.push(runCheckpointEvent(12, run, 'requested'));
    fixture.events.push(runCheckpointEvent(13, run, 'requested', ['src/unrelated.ts']));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN运行：未知 / 阻塞')).toBeTruthy();
    expect(screen.queryByText('D GREEN运行：未执行')).toBeNull();
  });

  it('shows only a bound true-test-failure debit and keeps PT and DT rounds separate', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    persistFailure(fixture);
    fixture.events.push(...reviewFailureFacts('pt', 'pt-review-1', 'p-review-1', 20, { chainId: 'ch_running' })
      .map(event => event.kind === 'review/failed'
        ? { ...event, payload: { ...event.payload, evidence: { verdict: 'fail', issues: [] } } } : event));
    fixture.events.push(...reviewFailureFacts('dt', 'dt-review-1', 'd-review-1', 30, { chainId: 'ch_running' })
      .map(event => event.kind === 'review/failed'
        ? { ...event, payload: { ...event.payload, evidence: { verdict: 'fail', issues: [] } } } : event));
    const view = cardView(fixture);

    render(<BoardCard view={view} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN运行：失败')).toBeTruthy();
    expect(screen.getByText('D GREEN失败：1/5')).toBeTruthy();
    expect(screen.getByText('PT真实返工：1/3')).toBeTruthy();
    expect(screen.getByText('DT真实返工：1/3')).toBeTruthy();
    expect(screen.queryByText(/验收通过|测试通过/)).toBeNull();
  });

  it('keeps the valid zero review-round count when a passed review has a terminal event', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(...acceptedReviewFacts('pt', 'pt-review-zero', 'p-zero', 20));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('PT真实返工：0/3')).toBeTruthy();
  });

  it('keeps PT rounds unknown when the accepted review terminal targets another task', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(...acceptedReviewFacts('pt', 'pt-review-terminal-target', 'p-terminal-target', 20).map(event => {
      if (event.kind !== 'review/passed') return event;
      return { ...event, payload: { ...event.payload, targetTaskId: 'other-target' } };
    }));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('PT真实返工：未知/3')).toBeTruthy();
  });

  it('keeps zero PT rounds when an accepted review terminal targets the valid rework root', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(...acceptedReviewReworkFacts('pt', 'pt-review-rework-root', 'p-rework', 'p-root', 20));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('PT真实返工：0/3')).toBeTruthy();
  });

  it('keeps PT rounds unknown when an accepted review terminal targets the wrong rework root', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(...acceptedReviewReworkFacts('pt', 'pt-review-wrong-rework-root', 'p-rework-wrong', 'p-root-wrong', 20).map(event => {
      if (event.kind !== 'review/passed') return event;
      return { ...event, payload: { ...event.payload, targetTaskId: 'other-root' } };
    }));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('PT真实返工：未知/3')).toBeTruthy();
  });

  it('keeps PT rounds unknown when a contract review has no terminal event', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    const facts = acceptedReviewFacts('pt', 'pt-review-missing-terminal', 'p-missing-terminal', 20);
    fixture.events.push(...facts.filter(event => event.kind !== 'review/passed'));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('PT真实返工：未知/3')).toBeTruthy();
  });

  it('keeps PT rounds unknown when the reviewer is not directly bound to the target task', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(...acceptedReviewFacts('pt', 'pt-review-wrong-parent', 'p-wrong-parent', 20).map(event => {
      if (event.kind !== 'task/created' || event.taskId !== 'pt-review-wrong-parent') return event;
      return { ...event, payload: { ...event.payload, parents: ['unrelated-task'] } };
    }));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('PT真实返工：未知/3')).toBeTruthy();
  });

  it('keeps PT rounds unknown when a review has conflicting terminal outcomes', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(...acceptedReviewFacts('pt', 'pt-review-conflict', 'p-conflict', 20));
    fixture.events.push(exactReviewTerminal(24, 'review/failed', 'pt-review-conflict', 'p-conflict'));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('PT真实返工：未知/3')).toBeTruthy();
  });

  it('keeps PT rounds unknown when a contract review record has extra fields', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(...acceptedReviewFacts('pt', 'pt-review-extra', 'p-extra', 20).map(event => {
      if (event.kind !== 'contract/review-recorded') return event;
      const review = event.payload['review'] as Record<string, unknown>;
      return { ...event, payload: { ...event.payload, review: { ...review, debug: 'unvalidated' } } };
    }));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('PT真实返工：未知/3')).toBeTruthy();
  });

  it('keeps PT rounds unknown when a terminal event has extra keys', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(...acceptedReviewFacts('pt', 'pt-review-terminal-extra', 'p-terminal-extra', 20).map(event => {
      if (event.kind !== 'review/passed') return event;
      return { ...event, payload: { ...event.payload, debug: 'unvalidated' } };
    }));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('PT真实返工：未知/3')).toBeTruthy();
  });

  it('keeps the GREEN counter unknown when a debit has no task-bound run record', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    fixture.events.push(persistedContractEvent(11, 'contract/run-assessed', { assessment: runAssessment('true-test-failure') }));
    fixture.events.push(failureLedgerEvent(12));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('keeps the GREEN counter unknown when the debit assessment is agent-authored', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    const run = runRecord();
    fixture.events.push(runRequestedEvent(11, run));
    fixture.events.push(runCheckpointEvent(12, run, 'running'));
    fixture.events.push(persistedContractEvent(13, 'contract/run-recorded', { run }, 't_d'));
    fixture.events.push(persistedContractEvent(14, 'contract/run-assessed', {
      assessment: { ...runAssessment('true-test-failure'), producer: 'agent-analysis', authorTaskId: 't_d' },
    }));
    fixture.events.push(failureLedgerEvent(15));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('keeps the GREEN counter unknown when run assessment and debit identities disagree', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    persistFailure(fixture, 11);
    const assessmentEvent = fixture.events.find(event => event.kind === 'contract/run-assessed')!;
    assessmentEvent.payload['assessment'] = {
      ...assessmentEvent.payload['assessment'] as Record<string, unknown>,
      id: 'different-assessment', failureObligationIds: ['other-obligation'],
    };

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('keeps the GREEN counter unknown when the assessment does not bind the debited obligation', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    persistFailure(fixture, 11);
    const assessmentEvent = fixture.events.find(event => event.kind === 'contract/run-assessed')!;
    assessmentEvent.payload['assessment'] = {
      ...assessmentEvent.payload['assessment'] as Record<string, unknown>,
      failureObligationIds: ['other-obligation'],
    };

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('keeps the GREEN counter unknown when only the debit assessmentId is mismatched', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    persistFailure(fixture, 11);
    const ledgerEvent = fixture.events.find(event => event.kind === 'contract/failure-ledger-recorded')!;
    (ledgerEvent.payload['entry'] as Record<string, unknown>)['assessmentId'] = 'different-assessment';

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN运行：未知 / 阻塞')).toBeTruthy();
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('keeps the GREEN counter unknown when a run has multiple assessment records', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    persistFailure(fixture, 11);
    fixture.events.push(persistedContractEvent(16, 'contract/run-assessed', {
      assessment: { ...runAssessment('true-test-failure'), id: 'assessment-duplicate' },
    }));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('keeps run and GREEN status unknown when a recorded CodeState has malformed nested repo facts', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    persistFailure(fixture, 11);
    const runEvent = fixture.events.find(event => event.kind === 'contract/run-recorded')!;
    const run = runEvent.payload['run'] as Record<string, unknown>;
    for (const key of ['before', 'after']) {
      const codeState = run[key] as Record<string, unknown>;
      codeState['repo'] = { ...(codeState['repo'] as Record<string, unknown>), baselineSha: { malformed: true } };
    }

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN运行：未知 / 阻塞')).toBeTruthy();
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('retains a failure projection for a RepoBinding baselineSha that is valid contract text', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    const run = runRecord();
    const codeState = run.before as unknown as Record<string, unknown>;
    codeState['repo'] = { ...(codeState['repo'] as Record<string, unknown>), baselineSha: 'approved-baseline-ref' };
    refreshCodeStateInputDigest(codeState);
    persistFailure(fixture, 11, run);

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN运行：失败')).toBeTruthy();
    expect(screen.getByText('D GREEN失败：1/5')).toBeTruthy();
  });

  it('keeps run and GREEN status unknown when CodeState inputDigest does not bind its inputs', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    const run = runRecord();
    persistFailure(fixture, 11, run);
    (run.before as unknown as Record<string, unknown>)['inputDigest'] = 'a'.repeat(64);

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN运行：未知 / 阻塞')).toBeTruthy();
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('keeps run and GREEN status unknown when a recorded output ArtifactRef is malformed', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    persistFailure(fixture, 11);
    const runEvent = fixture.events.find(event => event.kind === 'contract/run-recorded')!;
    const run = runEvent.payload['run'] as Record<string, unknown>;
    run['stdout'] = { ...(run['stdout'] as Record<string, unknown>), sha256: 'bad-hash' };

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN运行：未知 / 阻塞')).toBeTruthy();
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('keeps run and GREEN status unknown when a requested source ArtifactRef is malformed', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    persistFailure(fixture, 11);
    mutateResolvedRunRequests(fixture, resolved => {
      resolved['sourceArtifacts'] = [{ ...runArtifact, sha256: 'bad-hash' }];
    });

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN运行：未知 / 阻塞')).toBeTruthy();
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('keeps run and GREEN status unknown when the requested environment ArtifactRef is malformed', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    persistFailure(fixture, 11);
    mutateResolvedRunRequests(fixture, resolved => {
      resolved['environmentRef'] = { ...runArtifact, sha256: 'bad-hash' };
    });

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN运行：未知 / 阻塞')).toBeTruthy();
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('keeps GREEN status unknown when assessment evidence has a malformed ArtifactRef', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    persistFailure(fixture, 11);
    const assessmentEvent = fixture.events.find(event => event.kind === 'contract/run-assessed')!;
    const assessment = assessmentEvent.payload['assessment'] as Record<string, unknown>;
    const evidence = (assessment['evidenceRefs'] as Array<Record<string, unknown>>)[0]!;
    evidence['artifact'] = { ...(evidence['artifact'] as Record<string, unknown>), sha256: 'bad-hash' };

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN运行：未知 / 阻塞')).toBeTruthy();
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('keeps GREEN status unknown when assessment precedes its run-recorded event', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    persistFailure(fixture, 11);
    const assessmentEvent = fixture.events.find(event => event.kind === 'contract/run-assessed')!;
    assessmentEvent.seq = 12;

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN运行：未知 / 阻塞')).toBeTruthy();
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('keeps the GREEN counter unknown when the recorded run belongs to another task', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    persistFailure(fixture, 11);
    const runEvent = fixture.events.find(event => event.kind === 'contract/run-recorded')!;
    runEvent.taskId = 't_other';
    (runEvent.payload['run'] as Record<string, unknown>)['taskId'] = 't_other';

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('does not let an unapproved void lower a persisted GREEN debit', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    const run = runRecord();
    fixture.events.push(runRequestedEvent(11, run));
    fixture.events.push(runCheckpointEvent(12, run, 'running'));
    fixture.events.push(persistedContractEvent(13, 'contract/run-recorded', { run }, 't_d'));
    fixture.events.push(persistedContractEvent(14, 'contract/run-assessed', { assessment: runAssessment('true-test-failure') }));
    fixture.events.push(failureLedgerEvent(15));
    fixture.events.push(failureLedgerEvent(16, {
      id: 'void-1', runId: 'correction-run', action: 'void', debitId: 'debit-1',
      assessmentId: 'correction-assessment', basisRefs: ['correction-source'],
    }));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('keeps the GREEN counter unknown when a void points at a missing debit', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    persistFailure(fixture, 11);
    fixture.events.push(failureLedgerEvent(16, {
      id: 'void-bad', runId: 'correction-run', action: 'void', debitId: 'missing-debit',
      assessmentId: 'correction-assessment', basisRefs: ['correction-source'], correctionApprovalId: 'approval-correction',
    }));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
  });

  it('lowers a GREEN debit only with its persisted budget-correction approval', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    persistFailure(fixture, 11);
    const approval = {
      id: 'approval-correction', requestId: 'request-correction', candidateDigest: 'd'.repeat(64),
      context: { kind: 'budget-correction', chainId: 'ch_running', obligationId: 'obligation-a', debitIds: ['debit-1'] },
      decision: 'approved', source: 'userQuestions', answeredAt: 20,
    };
    fixture.events.push(persistedContractEvent(16, 'contract/failure-correction-approved', {
      approval, debitIds: ['debit-1'],
    }));
    fixture.events.push(failureLedgerEvent(17, {
      id: 'void-1', runId: 'correction-run', action: 'void', debitId: 'debit-1',
      assessmentId: 'correction-assessment', basisRefs: ['correction-source'], correctionApprovalId: 'approval-correction',
    }));

    render(<BoardCard view={cardView(fixture)} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN失败：0/5')).toBeTruthy();
  });

  it('shows current responsibility from the assigned role and leaves the next handler unknown without persisted routing', () => {
    const fixture = workflowFixture();
    history.replaceState({ kanbanTaskId: 't_w3' }, '');
    render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={async () => ({})} />);

    expect(screen.getByText('当前任务责任角色：W / wiki-bridge')).toBeTruthy();
    expect(screen.getByText('下一处理方：未知（无持久路由记录）')).toBeTruthy();
  });

  it('does not project legacy gate failures as a v2 five-run budget', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    for (let seq = 10; seq < 13; seq += 1) {
      fixture.events.push({ seq, chainId: 'ch_running', taskId: 't_d', kind: 'task/gate-failed',
        payload: { tddPlanRevision: 1, reason: 'legacy gate failed' }, author: 'system', at: seq });
    }
    const view = deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 })
      .flatMap((chainView) => chainView.tasks).find((taskView) => taskView.task.id === 't_d')!;

    render(<BoardCard view={view} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
    expect(screen.queryByText('D GREEN失败：3/5')).toBeNull();
  });

  it('shows infrastructure run faults separately from an unread review artifact', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5 }));
    const run = runRecord({ exitCode: null, signal: null, timedOut: true, aborted: false, infrastructureError: 'runner timeout' });
    fixture.events.push(runRequestedEvent(11, run));
    fixture.events.push(runCheckpointEvent(12, run, 'running'));
    fixture.events.push(persistedContractEvent(13, 'contract/run-recorded', { run }, 't_d'));
    fixture.events.push(persistedContractEvent(14, 'contract/run-assessed', { assessment: runAssessment('infrastructure') }));
    fixture.events.push(persistedContractEvent(15, 'contract/review-recorded', {
      review: {
        reviewTaskId: 'dt-review-current',
        target: { kind: 'delivery', taskId: 't_d', policyRef: contractRef('policy-v2'), planRef: contractRef('plan-v2'), codeDigest: 'f'.repeat(64) },
        result: { path: '.contract/reviews/dt-review-current.json', sha256: '1'.repeat(64), mediaType: 'application/json', complete: true },
        reasonKind: 'accepted',
      },
    }, 'dt-review-current'));

    history.replaceState({ kanbanTaskId: 't_d' }, '');
    render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={async () => ({})} />);
    expect(screen.getByText('D GREEN运行：运行故障')).toBeTruthy();
    expect(screen.getByText('验收结果：未知（ReviewResult 内容未读取）')).toBeTruthy();
    expect(screen.queryByText(/验收通过|测试通过/)).toBeNull();
  });

  it('keeps the GREEN failure counter unknown when the persisted plan has multiple obligations', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.events.push(planAdopted(10, { 'obligation-a': 5, 'obligation-b': 5 }));
    const view = deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 })
      .flatMap((chainView) => chainView.tasks).find((taskView) => taskView.task.id === 't_d')!;

    render(<BoardCard view={view} onOpen={() => {}} />);
    expect(screen.getByText('D GREEN失败：未知')).toBeTruthy();
    expect(screen.queryByText(/D GREEN失败：\d+\/5/)).toBeNull();
  });

  it('仅首次展开第一条并在看板挂载期间记住每链状态', () => {
    history.replaceState({}, '');
    const board = workflowFixture();
    for (const chain of board.chains.values()) chain.executionContractVersion = 2;
    const props = { snapshot: snapshot({ board }), postAction: async () => ({}) };
    const first = render(<KanbanBoard {...props} />);
    const titles = [...document.querySelectorAll<HTMLElement>('.dsh-kb-chain__title')];
    expect(titles).toHaveLength(3);
    expect(titles.map((title) => title.getAttribute('aria-expanded'))).toEqual(['true', 'false', 'false']);

    fireEvent.click(titles[1]!);
    expect(titles.map((title) => title.getAttribute('aria-expanded'))).toEqual(['true', 'true', 'false']);
    first.unmount();

    render(<KanbanBoard {...props} />);
    const remountedTitles = [...document.querySelectorAll<HTMLElement>('.dsh-kb-chain__title')];
    expect(remountedTitles.map((title) => title.getAttribute('aria-expanded'))).toEqual(['true', 'false', 'false']);
  });

  it('toggles chain expansion when the title is clicked again', () => {
    history.replaceState({}, '');
    const board = workflowFixture();
    for (const chain of board.chains.values()) chain.executionContractVersion = 2;
    render(<KanbanBoard snapshot={snapshot({ board })} postAction={async () => ({})} />);
    const title = document.querySelector<HTMLElement>('.dsh-kb-chain__title')!;
    expect(title.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(title);
    expect(title.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(title);
    expect(title.getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps the archived task detail read-only until returning to the list', () => {
    history.replaceState({ kanbanTaskId: 't_p' }, '');
    const fixture = workflowFixture();
    for (const t of fixture.tasks.values()) if (t.chainId === 'ch_running') t.status = 'archived';
    const { unmount } = render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={async () => ({})} />);
    expect(screen.getByRole('button', { name: '返回任务列表' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '概览' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '归档' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: '添加评论' })).toBeNull();
    unmount();
  });

  it('shows the pending merge state without a manual confirmation button', () => {
    history.replaceState({}, '');
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.status = 'awaiting-merge-confirm';
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    const postAction = vi.fn(async () => ({}));
    render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={postAction} />);
    expect(screen.getAllByText('合入待处理').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole('button', { name: '确认合入' })).toBeNull();
    expect(postAction).not.toHaveBeenCalled();
  });
  it('propagates a rejected unblock so the drawer cannot show false success', async () => {
    history.replaceState({ kanbanTaskId: 't_blocked' }, '');
    const fixture = workflowFixture();
    // 解除阻塞是已采纳 V2 链的能力；旧链只读，不提供恢复入口。
    fixture.chains.get('ch_blocked')!.executionContractVersion = 2;
    fixture.runtime.adoptedChains.set('ch_blocked', { ...DEFAULT_RUNTIME_POLICY, blockedDispositionVersion: 1 });
    fixture.tasks.get('t_blocked')!.blockedEpochId = 'current-epoch';
    fixture.events.push({
      seq: 20, chainId: 'ch_blocked', taskId: 't_blocked', kind: 'task/blocked',
      payload: { reason: 'runner-interrupted: offline', category: 'environment', owner: 'human-env',
        blockEpoch: { id: 'current-epoch', identity: null } },
      author: 'system', at: 900,
    });
    const postAction = vi.fn(async () => { throw new Error('server rejected'); });
    render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={postAction} />);
    fireEvent.click(screen.getByRole('button', { name: '解除阻塞' }));
    fireEvent.click(screen.getByRole('radio', { name: /继续修/ }));
    fireEvent.change(screen.getByLabelText('补充说明'), { target: { value: 'fix it' } });
    fireEvent.click(screen.getByRole('button', { name: '确认解除' }));
    expect(await screen.findByText(/解除阻塞失败/)).toBeTruthy();
    expect(screen.queryByText(/已解除阻塞/)).toBeNull();
  });
  it.each([true, false])('requires a bound interruption for the recovery button (%s)', bound => {
    history.replaceState({ kanbanTaskId: 't_d' }, '');
    const fixture = workflowFixture();
    const task = fixture.tasks.get('t_d')!;
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.runtime.adoptedChains.set('ch_running', DEFAULT_RUNTIME_POLICY);
    fixture.tasks.set(task.id, { ...task, status: 'interrupted' });
    const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
    fixture.runtime.currentByTarget.set(runtimeTargetKey(target), {
      target, roundId: 'round', attemptId: 'attempt', interruptionId: 'stop',
    });
    fixture.runtime.interruptions.set('stop', {
      id: 'stop', identity: bound ? { target, roundId: 'round', attemptId: 'attempt', sessionId: task.sessionId } : null, target, code: 'host-interrupted', category: 'environment-unavailable',
      source: 'host', confidence: 'verified', detail: 'lock timeout while resuming', evidenceRefs: [],
    });
    render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={async () => ({})} />);
    expect(screen.getByText('中断')).toBeTruthy();
    expect(screen.getByText(/lock timeout while resuming/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '继续' })).toBeNull();
    if (bound) expect(screen.getByRole('button', { name: '继续恢复' })).toBeTruthy();
    else expect(screen.queryByRole('button', { name: '继续恢复' })).toBeNull();
    expect(screen.queryByRole('button', { name: '解除阻塞' })).toBeNull();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });
  it('keeps committed waiver cancellation warning visible with failed session IDs', async () => {
    history.replaceState({ kanbanTaskId: 't_p' }, '');
    const fixture = workflowFixture();
    Object.assign(fixture.tasks.get('t_p')!, { assignee: 'pt', mode: 'review-plan' });
    fixture.events.push({ seq: 10, chainId: 'ch_running', taskId: 't_p', kind: 'review/failed', payload: {}, author: 'system', at: 10 });
    const store = createBoardStore({ fetchImpl: async () => new Response(JSON.stringify({ ok: true, committed: true,
      cancellationFailures: [{ taskId: 't_rework', sessionId: 'kbn-t_rework', code: 'cancel-failed' }] }), { status: 200 }) });
    render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={action => store.postAction(action)} />);
    fireEvent.click(screen.getByRole('button', { name: '豁免评审' }));
    fireEvent.change(screen.getByLabelText('豁免理由'), { target: { value: 'accept plan' } });
    fireEvent.click(screen.getByRole('button', { name: '确认豁免' }));
    const warning = await screen.findByRole('alert');
    expect(warning.textContent).toMatch(/豁免已提交.*仍可能运行.*手动停止.*kbn-t_rework/);
    expect(screen.getByRole('button', { name: '已豁免' }).getAttribute('disabled')).not.toBeNull();
    await new Promise(resolve => setTimeout(resolve, 900));
    expect(screen.getByRole('dialog', { name: '豁免评审' })).toBeTruthy();
    expect(store.getSnapshot().actionError).toBeNull();
  });

  it('does not submit a committed waiver again when Enter is pressed', async () => {
    history.replaceState({ kanbanTaskId: 't_p' }, '');
    const fixture = workflowFixture();
    Object.assign(fixture.tasks.get('t_p')!, { assignee: 'pt', mode: 'review-plan' });
    fixture.events.push({ seq: 10, chainId: 'ch_running', taskId: 't_p', kind: 'review/failed', payload: {}, author: 'system', at: 10 });
    const store = createBoardStore({ fetchImpl: async () => new Response(JSON.stringify({ ok: true, committed: true,
      cancellationFailures: [{ taskId: 't_rework', sessionId: 'kbn-t_rework', code: 'cancel-failed' }] }), { status: 200 }) });
    const postAction = vi.fn((action: unknown) => store.postAction(action));
    render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={postAction} />);
    fireEvent.click(screen.getByRole('button', { name: '豁免评审' }));
    fireEvent.change(screen.getByLabelText('豁免理由'), { target: { value: 'accept plan' } });
    fireEvent.click(screen.getByRole('button', { name: '确认豁免' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(postAction).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByLabelText('豁免理由'), { key: 'Enter' });
    expect(postAction).toHaveBeenCalledTimes(1);
  });

  it('shows full chain status, waiting and one aggregated decision when a sibling blocks the chain', () => {
    history.replaceState({ kanbanTaskId: 't_p' }, '');
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    const d = fixture.tasks.get('t_d')!;
    fixture.tasks.set(d.id, { ...d, status: 'blocked' });
    fixture.events.push({
      seq: 20, chainId: 'ch_running', taskId: d.id, kind: 'task/blocked',
      payload: { reason: 'plan-revision-required: needs approval', category: 'plan-revision-required', owner: 'human-decision' },
      author: 'system', at: 2000,
    });
    render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={async () => ({})} />);
    expect(screen.getAllByText('整链状态：待你决定').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('note', { name: '待你决定' })).toHaveLength(1);
    const note = screen.getByRole('note', { name: '待你决定' });
    expect(note.textContent).toContain('事实：');
    expect(note.textContent).toContain('现有选项：');
    expect(note.textContent).toContain('建议：');
    expect(note.textContent).toContain('不处理的后果：');
    expect(note.textContent).not.toContain('截止时间');
    expect(screen.getByText('整链：待你决定')).toBeTruthy();
    expect(screen.getByText('查看链路中待你决定的事项')).toBeTruthy();
  });

  it('keeps a system-managed failed card free of archive, retry and internal user to-dos', () => {
    history.replaceState({ kanbanTaskId: 't_d' }, '');
    const fixture = workflowFixture();
    const task = fixture.tasks.get('t_d')!;
    fixture.tasks.set(task.id, { ...task, status: 'failed' });
    fixture.events.push({
      seq: 20, chainId: 'ch_running', taskId: task.id, kind: 'task/failed',
      payload: { reason: 'stale-session: session invalidated', category: 'environment', owner: 'agent' },
      author: 'system', at: 2000,
    });
    render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={async () => ({})} />);
    expect(screen.getByText('系统处理中')).toBeTruthy();
    expect(screen.getByText(/系统正在处理，无需操作/)).toBeTruthy();
    expect(screen.getByLabelText('当前等待').textContent).toContain('当前等待：等待系统自动恢复');
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
    expect(screen.queryByRole('button', { name: '归档' })).toBeNull();
    expect(screen.queryByRole('note', { name: '待你决定' })).toBeNull();
    expect(document.body.textContent ?? '').not.toMatch(/请继续|解除阻塞|修字段|重跑/);
  });

  it('hides the unblock action for a D card that waits for an Ask Me revision approval', () => {
    history.replaceState({ kanbanTaskId: 't_d' }, '');
    const fixture = workflowFixture();
    const d = fixture.tasks.get('t_d')!;
    fixture.runtime.adoptedChains.set('ch_running', { ...DEFAULT_RUNTIME_POLICY, blockedDispositionVersion: 1 });
    fixture.tasks.set(d.id, { ...d, status: 'blocked', blockedEpochId: 'epoch-revision' });
    fixture.events.push(
      {
        seq: 20, chainId: 'ch_running', taskId: d.id, kind: 'contract/revision-requested',
        payload: {
          candidate: {
            id: 'rev-board-1',
            ref: { id: 'rev-board-1', revision: 1, digest: 'a'.repeat(64) },
            artifact: { path: 'objects/c.json', sha256: 'b'.repeat(64), mediaType: 'application/json', complete: true },
            requestingTaskId: d.id,
          },
          oldRefs: {},
        },
        author: 'system', at: 2000,
      },
      {
        seq: 21, chainId: 'ch_running', taskId: d.id, kind: 'task/blocked',
        payload: {
          reason: 'the approved verification method cannot execute',
          category: 'plan-revision-required', owner: 'human-decision',
          failureFact: {
            code: 'revision-approval-required', owner: 'human-decision', category: 'plan-revision-required',
            nextAction: 'Review candidate rev-board-1 in the owning session using Ask Me before resuming D.',
          },
        },
        author: 'd', at: 2001,
      },
    );
    render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={async () => ({})} />);
    // The card waits for a human approval, so no ordinary release button may appear.
    expect(screen.queryByRole('button', { name: '解除阻塞' })).toBeNull();
    const decision = screen.getByRole('note', { name: '待你决定' });
    expect(decision.textContent).toContain('待批准方法修订');
    expect(decision.textContent).toContain('rev-board-1');
  });

});
