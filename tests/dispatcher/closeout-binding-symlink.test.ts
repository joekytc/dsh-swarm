import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { PlanningScanJournal } from '../../src/services/planning-scan-journal.js';
import { prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision } from '../helpers/v2-admission-fixture.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { canonicalDigest, type PolicyBody, type Ref } from '../../src/domain/execution-contract.js';
import type { BoardState, KanbanEvent, Task } from '../../src/domain/types.js';
import { closeoutAuditProof, verifyCloseoutAuditRecovery } from '../../src/dispatcher/merge-proof.js';
import { publicationBodyDigests } from '../../src/domain/publication-body.js';
import { isCheckoutBoundDelivery, resolveMergeInput, runMergeGate } from '../../src/dispatcher/merge-gate.js';
import { realGitRun, samePath } from '../../src/dispatcher/merge-git.js';

vi.mock('../../src/domain/w3-parent-selection.js', () => ({
  selectFinalDParent: (state: BoardState) => ({ ok: true, finalD: state.tasks.get('symlink-d') }),
}));

const D_TASK_ID = 'symlink-d';
const W3_ID = 'symlink-w3';

function dTask(body: string): Task {
  return { id: 't_d', chainId: 'ch_1', title: 'd', body, assignee: 'd', status: 'done', mode: 'execute', priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: 'kbn-t_d', reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required' };
}

describe('closeout binding uses the approved symlink repoDir', () => {
  it('persists the approved symlink repoDir and verifyCloseoutAuditRecovery agrees with samePath', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'closeout-symlink-')));
    const repo = join(root, 'repo');
    const approvedRepo = join(root, 'approved-repo');
    const originDir = join(root, 'origin.git');
    const storageDir = join(root, 'storage');
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    try {
      mkdirSync(storageDir);
      git(root, 'init', '-q', '-b', 'feature/checkout', repo);
      git(repo, 'config', 'user.name', 'Fixture');
      git(repo, 'config', 'user.email', 'fixture@example.invalid');
      writeFileSync(join(repo, 'file.txt'), 'base\n');
      git(repo, 'add', 'file.txt');
      git(repo, 'commit', '-q', '-m', 'base');
      const baseSha = git(repo, 'rev-parse', 'HEAD');
      git(root, 'init', '-q', '--bare', originDir);
      git(repo, 'remote', 'add', 'origin', originDir);
      symlinkSync(repo, approvedRepo, 'dir');
      expect(approvedRepo).not.toBe(realpathSync(approvedRepo));
      expect(samePath(approvedRepo, repo)).toBe(true);

      const policyBody: PolicyBody = { repo: { repoDir: approvedRepo, commonGitDir: null, baselineSha: baseSha, baseBranch: 'master', targetBranch: 'feature/checkout', mergeTarget: 'feature/checkout', executionMode: 'checkout', worktreeName: 'task' },
        targets: [{ id: 't', text: 'Delivery', mandatory: true }], runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [{ targetId: 't', layer: 'unit', method: 'automated', gapId: null }], exactFiles: [], gaps: [], featurePushRequired: false };
      const policyRef = { id: 'policy', revision: 1, digest: canonicalDigest(policyBody) };
      const approval = { id: 'approval', requestId: 'request', candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: approvedRepo }, decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: Date.now() };
      const admitted = approvedPolicyAdmission({ ref: policyRef, body: policyBody, previous: null, sourceRefs: [approval.id] }, approval);
      const storeDir = join(root, 'events');
      const journalDir = join(root, 'journal');
      const store = new FileEventStore(storeDir);
      const artifacts = new MemoryExecutionArtifacts();
      const service = new KanbanService(store, undefined, new PlanningScanJournal(journalDir), undefined, () => 'acceptance');
      service.setContractArtifactStore(artifacts);
      await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
      const chain = await service.createChain({ title: 'delivery', ownerSessionId: 'owner', workspaceDir: approvedRepo, v2Admission: admitted.v2Admission, approvedPolicy: admitted.approvedPolicy }, 'human');
      const card = await service.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await service.addSpecCardAttachment(card.id, { name: 'repository', kind: 'file-prefetch', ref: approvedRepo }, 'v');
      await service.approveSpecCard(card.id, 'human');
      const task = { ...dTask('TARGET_REPO=' + approvedRepo + '\nTARGET_BRANCH=feature/checkout\nBASE_BRANCH=master\nMERGE_TARGET=feature/checkout'), id: D_TASK_ID, chainId: chain.id, status: 'todo' as const, sessionId: 'kbn-symlink-d' };
      await store.append({ chainId: chain.id, taskId: task.id, kind: 'task/created', author: 'v', at: Date.now(), payload: { ...task } });
      await service.snapshot();
      const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      const anchor = await prepareDeliveryWorktree({ chainId: chain.id, taskId: task.id, repoDir: approvedRepo, chainWorkspaceDir: approvedRepo, storageDir, baseSha, sourceTaskId: null, targetBranch: 'feature/checkout', executionMode: 'checkout', executionDirectory: repo });
      await service.bindRuntimeDeliveryAnchor(identity, anchor);
      writeFileSync(join(repo, 'file.txt'), 'delivered\n');
      git(repo, 'add', 'file.txt');
      git(repo, 'commit', '-q', '-m', 'delivery');
      const commit = git(repo, 'rev-parse', 'HEAD');
      await store.append({ chainId: chain.id, taskId: task.id, kind: 'task/claimed', author: 'system', at: Date.now(), payload: {} });
      await store.append({ chainId: chain.id, taskId: task.id, kind: 'task/completed', author: 'd', at: Date.now(), payload: { summary: 'delivered', completedAt: Date.now(), metadata: { branch: 'feature/checkout', worktree_dir: repo, commit_hash: commit } } });
      await service.snapshot();
      await service.requestChainMerge(chain.id);
      const state = await service.snapshot();
      const input = resolveMergeInput(state.tasks.get(task.id)!, state)!;
      expect(input.repoDir).toBe(repo);
      expect(input.worktreeDir).toBe(repo);
      expect(isCheckoutBoundDelivery(input)).toBe(true);
      expect(isCheckoutBoundDelivery({ ...input, worktreeDir: approvedRepo })).toBe(true);
      expect(isCheckoutBoundDelivery({ ...input, repoDir: approvedRepo })).toBe(true);

      const result = await runMergeGate(service, state, state.tasks.get(task.id)!, input, realGitRun, async () => true);
      const afterGate = await service.snapshot();
      expect(result, afterGate.events.map(event => JSON.stringify(event.payload)).join('\n')).toBe('merged');
      expect(afterGate.chains.get(chain.id)?.status).toBe('completed');

      const stageEvents = afterGate.events.filter(event => event.kind === 'chain/closeout-stage' && event.payload['stage'] === 'workspace-synced');
      expect(stageEvents.length).toBeGreaterThan(0);
      const body = afterGate.contracts!.policies.get(`${policyRef.id}:${policyRef.revision}`)!.body;
      for (const event of stageEvents) {
        const binding = event.payload['binding'] as { repoDir: string; worktreeDir: string };
        expect(binding.repoDir).toBe(body.repo.repoDir);
        expect(binding.repoDir).toBe(approvedRepo);
        expect(binding.repoDir).not.toBe(realpathSync(approvedRepo));
      }

      const vstate = afterGate;
      const dTaskNow = vstate.tasks.get(task.id)!;
      const w3 = { ...dTaskNow, id: W3_ID, title: 'w3', assignee: 'w', mode: 'kb', status: 'done', parents: [task.id] } as Task;
      vstate.tasks.set(W3_ID, w3);
      const rawMd = '# closeout\n';
      const publication = { taskId: W3_ID, phase: 'w3' as const, sourceRefs: [], pagePath: 'wiki/closeout.md', contentDigest: publicationBodyDigests(rawMd)[0]!, result: { path: 'pub/result.json', sha256: 'd'.repeat(64), mediaType: 'application/json', complete: true } };
      vstate.contracts!.publications.set(W3_ID, publication);
      const planRef: Ref = { id: 'plan-symlink', revision: 1, digest: 'b'.repeat(64) };
      const reviewTarget = { kind: 'delivery', taskId: task.id, policyRef: vstate.contracts!.active.get(chain.id)!.policyRef, planRef, codeDigest: commit };
      const reviewArtifact = { target: reviewTarget, verdict: 'pass', acceptance: 'accepted', evidenceRefs: ['evidence-1'], gaps: [], issues: [] };
      const reviewResult = { path: 'reviews/closeout.json', sha256: canonicalDigest(reviewArtifact), mediaType: 'application/json', complete: true };
      vstate.contracts!.reviews.set('review-closeout', { reviewTaskId: 'dt-closeout', target: reviewTarget, result: reviewResult, reasonKind: 'accepted' } as never);
      const proof = closeoutAuditProof(vstate, chain.id);
      expect(proof).not.toBeNull();
      expect(proof!.binding.repoDir).toBe(approvedRepo);
      const maxSeq = Math.max(0, ...vstate.events.map(event => event.seq));
      const stageEvent = (seq: number, stage: string, extra: Record<string, unknown> = {}) => ({ seq, at: Date.now(), chainId: chain.id, taskId: proof!.taskId, kind: 'chain/closeout-stage', author: 'system', payload: { stage, binding: proof!.binding, ...extra } }) as unknown as KanbanEvent;
      vstate.events.push(stageEvent(maxSeq + 1, 'audit-verified', { evidenceDigest: proof!.evidenceDigest }));
      vstate.events.push(stageEvent(maxSeq + 2, 'workspace-synced'));
      const verified = await verifyCloseoutAuditRecovery(vstate, W3_ID, async pagePath => ({ path: pagePath, rawMd }), async () => reviewArtifact);
      expect(verified).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
