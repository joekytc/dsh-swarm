import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { canonicalDigest, type ContractArtifactStore, type PolicyBody } from '../../src/domain/execution-contract.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { EventStore } from '../../src/domain/event-store.js';
import { PlanningScanJournal } from '../../src/services/planning-scan-journal.js';
import type { Task } from '../../src/domain/types.js';

import { MemoryExecutionArtifacts } from './contract-execution-fixture.js';
import {
  approvedPolicyAdmission,
  createDownstreamFixtureTask,
  persistFixtureAcceptanceDecision,
} from './v2-admission-fixture.js';

type CreateChainInput = Parameters<KanbanService['createChain']>[0];
type CreateChainActor = Parameters<KanbanService['createChain']>[1];
type CreateTaskInput = Parameters<KanbanService['createTask']>[0];
type CreateTaskActor = Parameters<KanbanService['createTask']>[1];

let sequence = 0;

export interface V2FixtureOptions {
  ownerSessionId?: string;
  repoDir?: string;
  artifacts?: ContractArtifactStore;
}

export class V2FixtureService extends KanbanService {
  private readonly repoDir: string;
  private readonly artifacts: ContractArtifactStore;

  constructor(store: EventStore, options: V2FixtureOptions = {}) {
    super(
      store,
      undefined,
      new PlanningScanJournal(mkdtempSync(join(tmpdir(), 'v2-fixture-journal-'))),
      undefined,
      () => 'acceptance',
    );
    this.repoDir = options.repoDir ?? mkdtempSync(join(tmpdir(), 'v2-fixture-repo-'));
    this.artifacts = options.artifacts ?? new MemoryExecutionArtifacts();
    this.setContractArtifactStore(this.artifacts);
  }

  override async createChain(input: CreateChainInput, actor: CreateChainActor) {
    const current = ++sequence;
    const policyBody: PolicyBody = {
      repo: {
        repoDir: this.repoDir,
        commonGitDir: join(this.repoDir, '.git'),
        baselineSha: '0'.repeat(40),
        targetBranch: 'main',
      },
      targets: [{ id: 'target-1', text: 'fixture target', mandatory: true }],
      runnerConstraints: [],
      dependencyGrants: [],
      environmentEffects: [],
      verificationRequirements: [{ targetId: 'target-1', layer: 'unit', method: 'automated', gapId: null }],
      exactFiles: [],
      gaps: [],
      featurePushRequired: false,
    };
    const policyRef = { id: `policy-${current}`, revision: 1, digest: canonicalDigest(policyBody) };
    const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: [`approval-${current}`] } as const;
    const ownerSessionId = input.ownerSessionId ?? this.repoDir;
    const approval = {
      id: `approval-${current}`,
      requestId: `approval-request-${current}`,
      candidateDigest: policyRef.digest,
      context: { kind: 'planning' as const, sessionId: ownerSessionId, repoDir: this.repoDir },
      decision: 'approved' as const,
      source: 'userQuestions' as const,
      answeredAt: Date.now(),
    } as never;
    const admitted = approvedPolicyAdmission(policy, approval);
    await persistFixtureAcceptanceDecision(this, admitted.v2Admission, this.artifacts);
    return super.createChain({
      ...input,
      ownerSessionId,
      workspaceDir: this.repoDir,
      executionContractVersion: 2,
      v2Admission: admitted.v2Admission,
      approvedPolicy: admitted.approvedPolicy,
    }, actor);
  }

  override async createTask(input: CreateTaskInput, actor: CreateTaskActor): Promise<Task> {
    const chain = this.snapshotSync().chains.get(input.chainId);
    if (chain?.executionContractVersion !== 2) return super.createTask(input, actor);
    return createDownstreamFixtureTask(this, input, actor === 'human' ? 'human' : 'v');
  }
}

export function v2FixtureService(store: EventStore, options: V2FixtureOptions = {}): V2FixtureService {
  return new V2FixtureService(store, options);
}
