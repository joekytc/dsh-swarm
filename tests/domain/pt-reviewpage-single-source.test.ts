import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { canonicalDigest, type PlanBody, type PolicyBody } from '../../src/domain/execution-contract.js';
import {
  describeRoleDelivery,
  PT_REVIEW_ARTIFACT_LOCATIONS,
  validateV2RoleDelivery,
  type RoleDeliveryContext,
} from '../../src/domain/role-contract.js';
import { resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { approvedPolicyAdmission, createDownstreamFixtureTask, persistFixtureAcceptanceDecision } from '../helpers/v2-admission-fixture.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';

type ArtifactLocation = 'artifacts_path' | 'review_evidence.reviewPage' | 'reviewPage';

const AUTHORITATIVE_LOCATIONS = ['artifacts_path', 'review_evidence.reviewPage'] as const;
const V2_COMPATIBILITY_LOCATION = 'reviewPage' as const;

let dshHome: string;
let previousDshHome: string | undefined;
const temporaryDirs: string[] = [];

beforeEach(() => {
  previousDshHome = process.env.DSH_HOME;
  dshHome = mkdtempSync(join(tmpdir(), 'pt-reviewpage-dsh-home-'));
  process.env.DSH_HOME = dshHome;
});

afterEach(() => {
  if (previousDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousDshHome;
  rmSync(dshHome, { recursive: true, force: true });
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirs.push(dir);
  return dir;
}

function ptReview(location: ArtifactLocation): Record<string, unknown> {
  const evidence: Record<string, unknown> = { verdict: 'pass', issues: [] };
  if (location === 'review_evidence.reviewPage') {
    evidence.reviewPage = {
      pagePath: 'projects/repo/reviews/pt.md',
      kbUrl: 'https://kb.example/#/page/projects/repo/reviews/pt.md',
    };
  } else if (location === 'artifacts_path') {
    evidence.artifacts_path = undefined;
  }
  const metadata: Record<string, unknown> = { review_evidence: evidence };
  if (location === 'artifacts_path') metadata.artifacts_path = '/repo/openspec/changes/a';
  if (location === V2_COMPATIBILITY_LOCATION) metadata.reviewPage = 'reviews/pt.md';
  return metadata;
}

async function legacyCompletion(location: ArtifactLocation): Promise<{ ok: true } | { ok: false; error: string }> {
  const dir = tempDir(`pt-reviewpage-legacy-${location.replaceAll('.', '-')}-`);
  const service = new KanbanService(new FileEventStore(dir));
  const chain = await service.createChain({ title: 'PT review page location', ownerSessionId: 'owner', workspaceDir: dir }, 'human');
  const pt = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'PT', assignee: 'pt', mode: 'review-plan' }, 'v');
  await service.claimTask(pt.id, 'system');
  try {
    const metadata = ptReview(location);
    const evidence = metadata.review_evidence as Record<string, unknown>;
    if (evidence.artifacts_path === undefined) delete evidence.artifacts_path;
    await service.completeTask(pt.id, { summary: 'review complete', metadata, completedAt: Date.now() }, 'pt', { boundTaskId: pt.id });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

interface V2ReviewFixture {
  service: KanbanService;
  taskId: string;
  metadata: Record<string, unknown>;
  context: RoleDeliveryContext;
}

async function v2ReviewFixture(location: ArtifactLocation): Promise<V2ReviewFixture> {
  const dir = tempDir(`pt-reviewpage-v2-${location.replaceAll('.', '-')}-`);
  const service = new KanbanService(
    new FileEventStore(join(dir, 'events')),
    undefined,
    new FileEventStore<never>(join(dir, 'planning')),
    (review, state) => resolveReviewDeliveryContext(state, review, 'pt'),
    () => 'acceptance',
  );
  const artifacts = new MemoryExecutionArtifacts();
  service.setContractArtifactStore(artifacts);

  const policyBody: PolicyBody = {
    repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
    targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
    runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
    verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null }],
    exactFiles: ['tests/a.test.ts'], gaps: [], featurePushRequired: false,
  };
  const policyRef = { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) };
  const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-a'] };
  const approval = {
    id: 'approval-a', requestId: 'approval-request-a', candidateDigest: policyRef.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: dir },
    decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 1,
  };
  const admitted = approvedPolicyAdmission(policy, approval);
  await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
  const chain = await service.createChain({
    title: 'PT review page location', ownerSessionId: 'owner', workspaceDir: dir,
    executionContractVersion: 2, v2Admission: admitted.v2Admission, approvedPolicy: admitted.approvedPolicy,
  }, 'human');
  const card = await service.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
  }, 'human');
  await service.approveSpecCard(card.id, 'human');

  const item: PlanBody['items'][number] = {
    id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
    method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
    cwd: '.', sourceRefs: ['analysis-a'], selection: { kind: 'files', values: ['tests/a.test.ts'] },
    expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'], gapId: null,
  };
  const planBody: PlanBody = { policyRef, items: [item], constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [] };
  const plan = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
  const planRef = { id: `plan-${plan.id}`, revision: 1, digest: canonicalDigest(planBody) };
  await service.claimTask(plan.id, 'system');
  await service.completeTask(plan.id, {
    summary: 'plan ready',
    metadata: {
      artifacts_path: join(dir, 'openspec', 'changes', 'a'),
      pt_decision: { needed: true, reason: 'The plan touches a shared contract.' },
      checklist_contract: {
        checklistContractVersion: 1,
        artifactsPath: join(dir, 'openspec', 'changes', 'a'),
        tasksPath: join(dir, 'openspec', 'changes', 'a', 'tasks.md'),
      },
      execution_plan: planBody,
      pt_risk: {
        policyRef, planRef,
        items: ['security-data', 'shared-contract', 'state-concurrency', 'runtime-impact', 'unit-coupling', 'verification'].map(key => ({
          key, status: key === 'shared-contract' ? 'hit' : 'clear', materialUnknown: false,
          basisRefs: [`fact-${key}`], reason: `${key} was checked against the approved scope`,
        })),
        lowRisk: {
          goalClear: true, localized: false, noSharedImpact: false,
          verificationSufficient: true, noImportantUnknown: true,
          reason: 'The plan touches a shared contract and requires PT review.',
        },
      },
    },
    completedAt: Date.now(),
  }, 'p', { boundTaskId: plan.id });

  const pt = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'PT', assignee: 'pt', mode: 'review-plan', parents: [plan.id] }, 'v');
  await service.claimTask(pt.id, 'system');
  const review: Record<string, unknown> = {
    target: { kind: 'plan', taskId: plan.id, policyRef, planRef },
    verdict: 'pass', evidenceRefs: ['analysis-a'], gaps: [], issues: [],
  };
  const metadata: Record<string, unknown> = { review_evidence: review };
  if (location === 'review_evidence.reviewPage') {
    review.reviewPage = { pagePath: 'projects/repo/reviews/pt.md', kbUrl: 'https://kb.example/#/page/projects/repo/reviews/pt.md' };
  } else if (location === 'artifacts_path') {
    metadata.artifacts_path = join(dir, 'openspec', 'changes', 'a');
  } else {
    metadata.reviewPage = 'reviews/pt.md';
  }
  const context: RoleDeliveryContext = {
    phase: 'pt', items: [item], featurePushRequired: false,
    currentTarget: { taskId: plan.id, policyRef, planRef, codeDigest: null },
  };
  return { service, taskId: pt.id, metadata, context };
}

async function v2Completion(location: ArtifactLocation): Promise<{ ok: true } | { ok: false; error: string }> {
  const fixture = await v2ReviewFixture(location);
  try {
    await fixture.service.completeTask(
      fixture.taskId,
      { summary: 'review complete', metadata: fixture.metadata, completedAt: Date.now() },
      'pt',
      { boundTaskId: fixture.taskId },
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

describe('PT reviewPage single source through production completion', () => {
  it.each(AUTHORITATIVE_LOCATIONS)('legacy receiver accepts %s', async location => {
    await expect(legacyCompletion(location)).resolves.toEqual({ ok: true });
  });

  it('legacy receiver accepts the top-level reviewPage compatibility alias', async () => {
    await expect(legacyCompletion(V2_COMPATIBILITY_LOCATION)).resolves.toEqual({ ok: true });
  });

  it('v2 production completion accepts artifacts_path', async () => {
    await expect(v2Completion('artifacts_path')).resolves.toEqual({ ok: true });
  });

  it('v2 completion rejects the legacy-only nested reviewPage locator because canonical evidence is closed', async () => {
    const result = await v2Completion('review_evidence.reviewPage');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('review_evidence.reviewPage is not allowed');
  });

  it('v2 production completion accepts the top-level reviewPage compatibility alias', async () => {
    await expect(v2Completion(V2_COMPATIBILITY_LOCATION)).resolves.toEqual({ ok: true });
  });

  it('v2 canonical PlanReviewResult keeps the nested KB page shape distinct from the locator', async () => {
    const fixture = await v2ReviewFixture('review_evidence.reviewPage');
    const review = fixture.metadata.review_evidence as Record<string, unknown>;
    expect(review.reviewPage).toEqual({
      pagePath: 'projects/repo/reviews/pt.md',
      kbUrl: 'https://kb.example/#/page/projects/repo/reviews/pt.md',
    });
    expect(review).not.toHaveProperty('artifacts_path');
  });

  it('v2 prompt explains the compatibility alias and names the nested authority', async () => {
    const fixture = await v2ReviewFixture(V2_COMPATIBILITY_LOCATION);
    const prompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      fixture.service.snapshotSync().tasks.get(fixture.taskId)!,
      fixture.service.snapshotSync(),
      false,
    );
    // V2 stays compact: the alias authority is a machine criterion owned by
    // the descriptor schema (and the kanban_complete tool description), not
    // prose repeated into every round of the prompt body.
    expect(prompt).not.toContain('顶层 reviewPage 是兼容别名');
    expect(JSON.stringify(describeRoleDelivery('pt', fixture.context).schema))
      .toContain('顶层 reviewPage 是兼容别名，权威位置是 review_evidence.reviewPage');
    expect(prompt).toContain('- delivery keys (handoff.metadata; derived from describeRoleDelivery):');
  });

  it('binds the schema and prompt location set to receiver-proven facts', async () => {
    const locations: ArtifactLocation[] = [...AUTHORITATIVE_LOCATIONS, V2_COMPATIBILITY_LOCATION];
    const receiverFacts = new Map<ArtifactLocation, boolean>();
    for (const location of locations) receiverFacts.set(location, (await legacyCompletion(location)).ok);

    const fixture = await v2ReviewFixture('artifacts_path');
    const schema = describeRoleDelivery('pt', fixture.context).schema;
    expect(schema.properties).toHaveProperty('reviewPage');
    expect(JSON.stringify(schema)).toContain('顶层 reviewPage 是兼容别名，权威位置是 review_evidence.reviewPage');
    const baseReview = structuredClone(fixture.metadata.review_evidence) as Record<string, unknown>;
    const payloadFor = (location: ArtifactLocation): Record<string, unknown> => {
      const review = structuredClone(baseReview);
      const payload: Record<string, unknown> = { review_evidence: review };
      if (location === 'artifacts_path') payload.artifacts_path = '/repo/openspec/changes/a';
      if (location === 'review_evidence.reviewPage') {
        review.reviewPage = { pagePath: 'projects/repo/reviews/pt.md', kbUrl: 'https://kb.example/#/page/projects/repo/reviews/pt.md' };
      }
      if (location === V2_COMPATIBILITY_LOCATION) payload.reviewPage = 'reviews/pt.md';
      return payload;
    };
    const schemaAccepted = locations.filter(location =>
      validateV2RoleDelivery('pt', payloadFor(location), fixture.context).length === 0);

    for (const location of AUTHORITATIVE_LOCATIONS) expect(receiverFacts.get(location)).toBe(true);
    expect(receiverFacts.get(V2_COMPATIBILITY_LOCATION)).toBe(true);
    expect(schemaAccepted).toEqual(['artifacts_path', V2_COMPATIBILITY_LOCATION]);
    expect(schemaAccepted.every(location => receiverFacts.get(location) === true)).toBe(true);
  });

  it('legacy prompt declares exactly the receiver-proven locations and nested shape', async () => {
    const dir = tempDir('pt-reviewpage-prompt-');
    const service = new KanbanService(new FileEventStore(dir));
    const chain = await service.createChain({ title: 'prompt', ownerSessionId: 'owner', workspaceDir: dir }, 'human');
    const pt = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'PT', assignee: 'pt', mode: 'review-plan' }, 'v');
    const prompt = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, pt, await service.snapshot(), true);

    for (const location of AUTHORITATIVE_LOCATIONS) expect(prompt).toContain(location);
    expect(prompt).toContain('artifacts_path 位于 handoff.metadata 顶层');
    expect(prompt).toContain('review_evidence.reviewPage 位于 handoff.metadata.review_evidence 内');
    expect(prompt).toContain('顶层 reviewPage 是兼容别名');
    expect(prompt).toContain('"reviewPage":{"type":"string","minLength":1}');
    expect(prompt).not.toContain('两者均为 metadata 顶层键');
  });

  it.each([
    ['no location', { review_evidence: { verdict: 'pass', issues: [] } }],
    ['empty string', { review_evidence: { verdict: 'pass', issues: [] }, artifacts_path: '' }],
    ['top-level object', { review_evidence: { verdict: 'pass', issues: [] }, artifacts_path: { pagePath: 'reviews/pt.md', kbUrl: 'https://kb.example/#/page/reviews/pt.md' } }],
    ['nested object missing kbUrl', { review_evidence: { verdict: 'pass', issues: [], reviewPage: { pagePath: 'reviews/pt.md' } } }],
  ])('legacy production completion rejects %s', async (_name, metadata) => {
    const dir = tempDir('pt-reviewpage-invalid-');
    const service = new KanbanService(new FileEventStore(dir));
    const chain = await service.createChain({ title: 'invalid review locator', ownerSessionId: 'owner', workspaceDir: dir }, 'human');
    const pt = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'PT', assignee: 'pt', mode: 'review-plan' }, 'v');
    await service.claimTask(pt.id, 'system');
    await expect(service.completeTask(
      pt.id,
      { summary: 'review complete', metadata, completedAt: Date.now() },
      'pt',
      { boundTaskId: pt.id },
    )).rejects.toThrow(/review evidence required: metadata\.artifacts_path .* 或 review_evidence\.reviewPage/);
  });

  it('derives the public review page type from the location table instead of mirroring its shape', () => {
    const source = PT_REVIEW_ARTIFACT_LOCATIONS
      .find(location => location.completeKey === 'review_evidence.reviewPage')!.valueSchema;
    const typeSource = readFileSync(join(process.cwd(), 'src/domain/types.ts'), 'utf8');
    expect(typeSource).toContain("export type { PtReviewPageEvidence as ReviewPageEvidence } from './role-contract.js'");
    expect(typeSource).not.toMatch(/interface ReviewPageEvidence/);
    expect(typeSource).not.toContain('pagePath');
    expect(typeSource).not.toContain('kbUrl');
    expect(source).toEqual({
      type: 'object',
      properties: { pagePath: { type: 'string', minLength: 1 }, kbUrl: { type: 'string', minLength: 1 } },
      required: ['pagePath', 'kbUrl'],
      additionalProperties: false,
    });
  });
});
