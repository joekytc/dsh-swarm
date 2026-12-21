import { describe, it, expect } from 'vitest';
import { emptyContractIndex, applyContractEvent } from '../../src/domain/contract-projection.js';
import { resolveContract } from '../../src/domain/contract-policy.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import type { ArtifactRef, PendingPublicationRecord, PublicationRecord } from '../../src/domain/execution-contract.js';
import { contractFixture } from '../helpers/contract-fixtures.js';

function failureReadyIndex(f: ReturnType<typeof contractFixture>) {
 let index = applyContractEvent(emptyContractIndex(), { type: 'contract/policy-approved', chainId: f.chainId, policy: f.policy, approval: f.index.approvals.get('approval-a')! });
 index = applyContractEvent(index, { type: 'contract/plan-proposed', chainId: f.chainId, plan: f.plan, producerTaskId: 'p-task' });
 index = applyContractEvent(index, { type: 'contract/plan-adopted', chainId: f.chainId, planRef: f.plan.ref, expectedPolicyRef: f.policy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'], budgetSnapshot: { 'obligation-a': 3 }, obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved-obligation'] }] });
 const request = { request: { requestId: f.run.requestId, chainId: f.chainId, taskId: f.run.taskId, itemId: f.item.id, origin: 'd-gate' as const, expectedPolicyRef: f.policy.ref, expectedPlanRef: f.plan.ref, selectedFiles: [] }, argv: f.run.argv, cwd: f.run.cwd, command: 'npm test', sourceArtifacts: [], selectedFiles: [], environmentRef: f.run.stdout };
 index = applyContractEvent(index, { type: 'contract/run-requested', chainId: f.chainId, request, before: f.code, requestedAt: 1, effectiveTimeoutMs: 1000 });
 index = applyContractEvent(index, { type: 'contract/run-checkpoint', chainId: f.chainId, pending: { ...index.pendingRuns.get(f.run.requestId)!, state: 'running' } });
 const run = { ...f.run, process: { ...f.run.process, exitCode: 1 } };
 index = applyContractEvent(index, { type: 'contract/run-recorded', chainId: f.chainId, run });
 const assessment = { id: 'assessment-failure', runId: run.id, category: 'true-test-failure' as const, producer: 'agent-analysis' as const, failureObligationIds: ['obligation-a'], authorTaskId: run.taskId, authorSessionId: run.sessionId, caseCount: 1, observedFiles: ['tests/a.test.ts'], evidenceRefs: [{ id: 'failure-output', artifact: run.stdout }], explanation: 'Assertion failure associated with obligation-a' };
 index = applyContractEvent(index, { type: 'contract/run-assessed', chainId: f.chainId, assessment });
 const entry = { id: 'debit-a', chainId: f.chainId, obligationId: 'obligation-a', runId: run.id, action: 'debit' as const, debitId: null, assessmentId: assessment.id, basisRefs: ['failure-output'], correctionApprovalId: null };
 return { index, run, assessment, entry, event: { type: 'contract/failure-ledger-recorded' as const, chainId: f.chainId, entry } };
}

function expectReviewRejected(index: ReturnType<typeof emptyContractIndex>, event: unknown) {
 const before = structuredClone(index);
 expect(() => applyContractEvent(index, event as Parameters<typeof applyContractEvent>[1])).toThrow();
 expect(index).toEqual(before);
}

function publicationRecord(overrides: Partial<PendingPublicationRecord> = {}): PendingPublicationRecord {
 return {
  requestId: 'publication-request-a', taskId: 'w2-task-a', phase: 'w2',
  sourceRefs: [{ id: 'delivery-a', revision: 1, digest: 'a'.repeat(64) }],
  pagePath: 'space/pages/page-a', contentDigest: 'b'.repeat(64),
  step: 'requested', result: null,
  ...overrides,
 };
}

function publicationArtifact(overrides: Partial<ArtifactRef> = {}): ArtifactRef {
 return {
  path: 'objects/publication-result.json', sha256: 'c'.repeat(64),
  mediaType: 'application/json', complete: true,
  ...overrides,
 };
}

function addVerifiedPublicationHistory(index: ReturnType<typeof emptyContractIndex>, chainId: string, requestedRecord: PendingPublicationRecord) {
 let next = applyContractEvent(index, {
  type: 'contract/publication-checkpoint', chainId, publication: requestedRecord,
 });
 const writtenRecord = { ...requestedRecord, step: 'written' as const, result: publicationArtifact() };
 next = applyContractEvent(next, {
  type: 'contract/publication-checkpoint', chainId, publication: writtenRecord,
 });
 const verifiedRecord = {
  ...writtenRecord,
  step: 'verified' as const,
  result: publicationArtifact({ path: 'objects/verified-page.json', sha256: 'd'.repeat(64) }),
 };
 next = applyContractEvent(next, {
  type: 'contract/publication-checkpoint', chainId, publication: verifiedRecord,
 });
 const publication: PublicationRecord = {
  taskId: verifiedRecord.taskId, phase: verifiedRecord.phase,
  sourceRefs: verifiedRecord.sourceRefs, pagePath: verifiedRecord.pagePath,
  contentDigest: verifiedRecord.contentDigest, result: verifiedRecord.result!,
 };
 return { chainId, index: next, requestedRecord, writtenRecord, verifiedRecord, publication };
}

function verifiedPublicationHistory() {
 const chainId = 'chain-a';
 const requestedRecord = publicationRecord();
 return addVerifiedPublicationHistory(emptyContractIndex(), chainId, requestedRecord);
}

function expectPublicationRejected(index: ReturnType<typeof emptyContractIndex>, event: unknown) {
 const before = structuredClone(index);
 expect(() => applyContractEvent(index, event as Parameters<typeof applyContractEvent>[1])).toThrow();
 expect(index).toEqual(before);
}

function proposedPlanIndex(f: ReturnType<typeof contractFixture>, producerTaskId: string) {
 const approved = applyContractEvent(emptyContractIndex(), {
  type: 'contract/policy-approved', chainId: f.chainId, policy: f.policy,
  approval: f.index.approvals.get('approval-a')!,
 });
 return applyContractEvent(approved, {
  type: 'contract/plan-proposed', chainId: f.chainId, plan: f.plan, producerTaskId,
 });
}

function proposedAmendmentPlanIndex(f: ReturnType<typeof contractFixture>, producerTaskId: string, unrelatedPredecessor = false) {
 let index = applyContractEvent(emptyContractIndex(), {
  type: 'contract/policy-approved', chainId: f.chainId, policy: f.policy,
  approval: f.index.approvals.get('approval-a')!,
 });
 index = applyContractEvent(index, {
  type: 'contract/plan-proposed', chainId: f.chainId, plan: f.plan, producerTaskId: 'p-original',
 });
 index = applyContractEvent(index, {
  type: 'contract/plan-adopted', chainId: f.chainId, planRef: f.plan.ref,
  expectedPolicyRef: f.policy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'],
  budgetSnapshot: { 'obligation-a': 3 },
  obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved-obligation'] }],
 });

 let planPredecessor = f.plan.ref;
 if (unrelatedPredecessor) {
  const unrelatedPlan = {
   ...f.plan,
   ref: { ...f.plan.ref, id: 'unrelated-plan' },
   previous: null,
   sourceRefs: ['unrelated-plan-analysis'],
  };
  index = applyContractEvent(index, {
   type: 'contract/plan-proposed', chainId: f.chainId, plan: unrelatedPlan,
   producerTaskId: 'p-unrelated-plan',
  });
  planPredecessor = unrelatedPlan.ref;
 }

 const candidateDigest = 'c'.repeat(64);
 const revisionCandidate = {
  id: 'amendment-candidate',
  ref: { id: 'amendment-candidate', revision: 1, digest: candidateDigest },
  artifact: { path: 'amendment-candidate.json', sha256: candidateDigest, mediaType: 'application/json', complete: true },
  requestingTaskId: 'd-amendment-task', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: candidateDigest,
 };
 index = applyContractEvent(index, {
  type: 'contract/revision-requested', chainId: f.chainId, taskId: revisionCandidate.requestingTaskId,
  candidate: revisionCandidate, oldRefs: { policyRef: f.policy.ref, planRef: f.plan.ref }, codeDigest: candidateDigest,
 });
 const approval = {
  id: 'amendment-approval', requestId: 'amendment-request', candidateDigest,
  context: { kind: 'amendment' as const, chainId: f.chainId, taskId: revisionCandidate.requestingTaskId, policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: candidateDigest },
  decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 3,
 };
 const policyBody = { ...f.policy.body, targets: f.policy.body.targets.map(target => ({ ...target, text: `${target.text} under the approved amendment` })) };
 const policy = {
  ...f.policy,
  ref: { ...f.policy.ref, revision: f.policy.ref.revision + 1, digest: canonicalDigest(policyBody) },
  body: policyBody,
  previous: f.policy.ref,
  sourceRefs: [approval.id],
 };
 index = applyContractEvent(index, { type: 'contract/policy-approved', chainId: f.chainId, policy, approval });
 const planBody = { ...f.plan.body, policyRef: policy.ref };
 const plan = {
  ...f.plan,
  ref: { ...planPredecessor, revision: planPredecessor.revision + 1, digest: canonicalDigest(planBody) },
  body: planBody,
  previous: planPredecessor,
  sourceRefs: ['amendment-plan-analysis'],
 };
 index = applyContractEvent(index, { type: 'contract/plan-proposed', chainId: f.chainId, plan, producerTaskId });
 return { index, policy, plan, approval };
}

function approvedSamePolicyPlanIndex(f: ReturnType<typeof contractFixture>, producerTaskId: string) {
 let index = applyContractEvent(emptyContractIndex(), {
  type: 'contract/policy-approved', chainId: f.chainId, policy: f.policy,
  approval: f.index.approvals.get('approval-a')!,
 });
 index = applyContractEvent(index, {
  type: 'contract/plan-proposed', chainId: f.chainId, plan: f.plan, producerTaskId: 'p-original',
 });
 index = applyContractEvent(index, {
  type: 'contract/plan-adopted', chainId: f.chainId, planRef: f.plan.ref,
  expectedPolicyRef: f.policy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'],
  budgetSnapshot: { 'obligation-a': 3 },
  obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved-obligation'] }],
 });

 const candidateDigest = 'd'.repeat(64);
 const revisionCandidate = {
  id: 'same-policy-candidate',
  ref: { id: 'same-policy-candidate', revision: 1, digest: candidateDigest },
  artifact: { path: 'same-policy-candidate.json', sha256: candidateDigest, mediaType: 'application/json', complete: true },
  requestingTaskId: producerTaskId, policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: candidateDigest,
 };
 index = applyContractEvent(index, {
  type: 'contract/revision-requested', chainId: f.chainId, taskId: producerTaskId,
  candidate: revisionCandidate, oldRefs: { policyRef: f.policy.ref, planRef: f.plan.ref }, codeDigest: candidateDigest,
 });

 const plan = {
  ...f.plan,
  ref: { ...f.plan.ref, revision: f.plan.ref.revision + 1 },
  previous: f.plan.ref,
  sourceRefs: ['same-policy-plan-analysis'],
 };
 index = applyContractEvent(index, { type: 'contract/plan-proposed', chainId: f.chainId, plan, producerTaskId });
 const approval = {
  id: 'same-policy-approval', requestId: 'same-policy-request', candidateDigest,
  context: { kind: 'amendment' as const, chainId: f.chainId, taskId: producerTaskId, policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: candidateDigest },
  decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 4,
 };
 index = applyContractEvent(index, {
  type: 'contract/revision-approved', chainId: f.chainId, candidateRef: revisionCandidate.ref,
  approval, newPolicyRef: f.policy.ref, newPlanRef: plan.ref,
 });
 const alternatePlan = {
  ...plan,
  ref: { ...plan.ref, revision: plan.ref.revision + 1 },
  previous: plan.ref,
  sourceRefs: ['alternate-same-policy-plan-analysis'],
 };
 const withAlternate = applyContractEvent(index, {
  type: 'contract/plan-proposed', chainId: f.chainId, plan: alternatePlan, producerTaskId,
 });
 return { index, withAlternate, plan, alternatePlan, approval };
}

describe('contract projection', () => {
 it('creates independent complete indexes', () => {
  const a = emptyContractIndex(); const b = emptyContractIndex();
  expect(Object.keys(a)).toHaveLength(23);
  a.consumedApprovals.set('x', 'receipt-digest'); expect(b.consumedApprovals.size).toBe(0);
 });
 it('projects a chat-confirmed policy delta as policy-only approval evidence', async () => {
  const f = contractFixture();
  try {
   const id = 'chat-approval-a';
   const policy = { ...f.policy, sourceRefs: [id] };
   const approval = {
    id, requestId: 'planning-delta-request-a', candidateDigest: policy.ref.digest,
    context: { kind: 'planning' as const, sessionId: 'session-a', repoDir: policy.body.repo.repoDir },
    decision: 'approved' as const, source: 'userMessage' as const, answeredAt: 2,
   };
   const approvalRef = JSON.stringify({ path: 'objects/policy-delta.json', sha256: 'd'.repeat(64), mediaType: 'application/json', complete: true });
   const event = { type: 'contract/policy-delta-approved' as const, chainId: f.chainId, policy, approval, approvalRef, deltaDigest: 'e'.repeat(64) };
   const next = applyContractEvent(emptyContractIndex(), event);
   expect(next.policyApprovals.get(id)).toEqual(event);
   expect(next.approvals.has(id)).toBe(false);
   expect(next.active.get(f.chainId)?.policyRef).toEqual(policy.ref);
   expect(resolveContract(next, f.chainId)).toMatchObject({ ok: true, value: { policy } });
   expect(applyContractEvent(next, event)).toEqual(next);
  } finally { await f.dispose(); }
  });
it('projects a bound root approval immutably and rejects tampering', async () => {
  const f = contractFixture();
  try {
   const old = emptyContractIndex();
   const event = { type: 'contract/policy-approved' as const, chainId: f.chainId, policy: f.policy, approval: f.index.approvals.get('approval-a')! };
   const next = applyContractEvent(old, event);
   expect(next.active.get(f.chainId)?.policyRef).toEqual(f.policy.ref);
   expect(old.active.size).toBe(0);
   expect(applyContractEvent(next, event)).toEqual(next);
   expect(() => applyContractEvent(old, { ...event, approval: { ...event.approval, candidateDigest: '0'.repeat(64) } })).toThrow();
   expect(() => applyContractEvent(old, { ...event, extra: true } as typeof event)).toThrow();
  } finally { await f.dispose(); }
 });
});

it('proposes without activation and adopts with CAS, budgets and replay', async () => {
 const f = contractFixture();
 try {
  const root = applyContractEvent(emptyContractIndex(), { type: 'contract/policy-approved', chainId: f.chainId, policy: f.policy, approval: f.index.approvals.get('approval-a')! });
  const proposal = { type: 'contract/plan-proposed' as const, chainId: f.chainId, plan: f.plan, producerTaskId: 'p-task' };
  const proposed = applyContractEvent(root, proposal);
  expect(proposed.active.get(f.chainId)?.planRef).toBeNull();
  expect(root.plans.size).toBe(0);
  expect(() => applyContractEvent(proposed, { ...proposal, producerTaskId: 'different-producer' })).toThrow();
  expect(() => applyContractEvent(root, { ...proposal, chainId: 'other' })).toThrow();
  const adoption = { type: 'contract/plan-adopted' as const, chainId: f.chainId, planRef: f.plan.ref, expectedPolicyRef: f.policy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'], budgetSnapshot: { 'obligation-a': 3 }, obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['pt-pass'] }] };
  const adopted = applyContractEvent(proposed, adoption);
  expect(adopted.active.get(f.chainId)?.planRef).toEqual(f.plan.ref);
  expect(adopted.budgetLimits.get('chain-a:obligation-a')).toBe(3);
  expect(applyContractEvent(adopted, adoption)).toEqual(adopted);
  expect(() => applyContractEvent(adopted, { ...adoption, expectedPlanRef: f.plan.ref })).toThrow();
  expect(() => applyContractEvent(adopted, { ...adoption, basisRefs: ['different-basis'] })).toThrow();
  const unrelated = structuredClone(proposed);
  unrelated.active.set('other-chain', { policyRef: f.policy.ref, planRef: null });
  expect(() => applyContractEvent(unrelated, { ...adoption, chainId: 'other-chain' })).toThrow();
  expect(() => applyContractEvent(adopted, { ...adoption, budgetSnapshot: { 'obligation-a': 4 } })).toThrow();
  expect(() => applyContractEvent(proposed, { ...adoption, budgetSnapshot: {} })).toThrow();
  expect(() => applyContractEvent(proposed, { ...adoption, expectedPolicyRef: { ...f.policy.ref, revision: 2 } })).toThrow();
  adopted.plans.clear(); expect(proposed.plans.size).toBe(1);
 } finally { await f.dispose(); }
});

it('rejects a zero obligation budget in the formal plan adoption snapshot without mutation', async () => {
 const f = contractFixture();
 try {
  const root = applyContractEvent(emptyContractIndex(), { type: 'contract/policy-approved', chainId: f.chainId, policy: f.policy, approval: f.index.approvals.get('approval-a')! });
  const proposed = applyContractEvent(root, { type: 'contract/plan-proposed', chainId: f.chainId, plan: f.plan, producerTaskId: 'p-task' });
  const adoption = { type: 'contract/plan-adopted' as const, chainId: f.chainId, planRef: f.plan.ref, expectedPolicyRef: f.policy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'], budgetSnapshot: { 'obligation-a': 0 }, obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved-obligation'] }] };
  const before = structuredClone(proposed);
  expect(() => applyContractEvent(proposed, adoption)).toThrow();
  expect(proposed).toEqual(before);
 } finally { await f.dispose(); }
});

it('registers exact revision requests immutably and rejects context drift', async () => {
 const f = contractFixture();
 try {
  const index = f.index;
  const digest = 'a'.repeat(64);
  const candidate = { id: 'candidate-a', ref: { id: 'candidate-a', revision: 1, digest }, artifact: { path: 'immutable/candidate.json', sha256: digest, mediaType: 'application/json', complete: true }, requestingTaskId: 'task-a', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: digest };
  const event = { type: 'contract/revision-requested' as const, chainId: f.chainId, taskId: 'task-a', candidate, oldRefs: { policyRef: f.policy.ref, planRef: f.plan.ref }, codeDigest: digest };
  const next = applyContractEvent(index, event);
  expect(next.revisionCandidates.get(candidate.id)).toEqual(candidate);
  expect(index.revisionCandidates.size).toBe(0);
  expect(applyContractEvent(next, event)).toEqual(next);
  for (const changed of [
   { ...event, chainId: 'other' }, { ...event, taskId: 'other' },
   { ...event, codeDigest: 'b'.repeat(64) },
   { ...event, oldRefs: { ...event.oldRefs, planRef: { ...f.plan.ref, revision: 99 } } },
   { ...event, candidate: { ...candidate, artifact: { ...candidate.artifact, complete: false } } },
   { ...event, candidate: { ...candidate, ref: { ...candidate.ref, revision: 0 } } },
   { ...event, candidate: { ...candidate, artifact: { ...candidate.artifact, path: 'different' } } },
  ]) expect(() => applyContractEvent(next, changed)).toThrow();
  next.revisionCandidates.get(candidate.id)!.artifact = { ...candidate.artifact, path: 'mutated' };
  expect(candidate.artifact.path).toBe('immutable/candidate.json');
 } finally { await f.dispose(); }
});

it('stages amendment policy and plan without activating or consuming approval', async () => {
 const f = contractFixture();
 try {
  const digest = 'c'.repeat(64);
  const candidate = { id: 'revision-c', ref: { id: 'revision-c', revision: 1, digest }, artifact: { path: 'candidate.json', sha256: digest, mediaType: 'application/json', complete: true }, requestingTaskId: 'task-c', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: digest };
  let index = applyContractEvent(f.index, { type: 'contract/revision-requested', chainId: f.chainId, taskId: 'task-c', candidate, oldRefs: { policyRef: f.policy.ref, planRef: f.plan.ref }, codeDigest: digest });
  const approval = { id: 'amendment-c', requestId: 'request-c', candidateDigest: digest, context: { kind: 'amendment' as const, chainId: f.chainId, taskId: 'task-c', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: digest }, decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 2 };
  const policy = { ...f.policy, ref: { ...f.policy.ref, revision: 2 }, previous: f.policy.ref, sourceRefs: [approval.id] };
  const event = { type: 'contract/policy-approved' as const, chainId: f.chainId, policy, approval };
  const staged = applyContractEvent(index, event);
  expect(staged.active).toEqual(index.active);
  expect(staged.consumedApprovals.has(approval.id)).toBe(false);
  expect(applyContractEvent(staged, event)).toEqual(staged);
  expect(() => applyContractEvent(staged, { ...event, approval: { ...approval, requestId: 'different' } })).toThrow();
  expect(() => applyContractEvent(index, { ...event, chainId: 'other' })).toThrow();
  expect(() => applyContractEvent(index, { ...event, approval: { ...approval, candidateDigest: policy.ref.digest } })).toThrow();
  const body = { ...f.plan.body, policyRef: policy.ref };
  const plan = { ...f.plan, body, ref: { ...f.plan.ref, revision: 2, digest: canonicalDigest(body) }, previous: f.plan.ref };
  // Production indexes store immutable objects by version key.
  staged.plans.set(`${f.plan.ref.id}:${f.plan.ref.revision}`, f.plan);
  const proposed = applyContractEvent(staged, { type: 'contract/plan-proposed', chainId: f.chainId, plan, producerTaskId: 'p-task' });
  expect(proposed.active).toEqual(index.active);
 } finally { await f.dispose(); }
});

it.each([false, true])('replays complete revision transaction with changed policy %s', async changed => {
 const f = contractFixture();
 try {
  let index = applyContractEvent(emptyContractIndex(), { type: 'contract/policy-approved', chainId: f.chainId, policy: f.policy, approval: f.index.approvals.get('approval-a')! });
  index = applyContractEvent(index, { type: 'contract/plan-proposed', chainId: f.chainId, plan: f.plan, producerTaskId: 'p' });
  const adoption = { type: 'contract/plan-adopted' as const, chainId: f.chainId, planRef: f.plan.ref, expectedPolicyRef: f.policy.ref, expectedPlanRef: null, basisRefs: ['pt'], budgetSnapshot: { 'obligation-a': 3 }, obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['pt'] }] };
  index = applyContractEvent(index, adoption);
  const before = structuredClone(index);
  const replacement = { ...f.plan, ref: { ...f.plan.ref, id: 'unapproved-new-plan' }, previous: null };
  const withReplacement = applyContractEvent(index, { type: 'contract/plan-proposed', chainId: f.chainId, plan: replacement, producerTaskId: 'p' });


  const digest = 'd'.repeat(64);
  const candidate = { id: 'revision-d', ref: { id: 'revision-d', revision: 1, digest }, artifact: { path: 'immutable.json', sha256: digest, mediaType: 'application/json', complete: true }, requestingTaskId: 'task-d', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: digest };
  index = applyContractEvent(index, { type: 'contract/revision-requested', chainId: f.chainId, taskId: 'task-d', candidate, oldRefs: { policyRef: f.policy.ref, planRef: f.plan.ref }, codeDigest: digest });
  const approval = { id: 'approval-d', requestId: 'request-d', candidateDigest: digest, context: { kind: 'amendment' as const, chainId: f.chainId, taskId: 'task-d', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: digest }, decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 2 };
  const policyBody = { ...f.policy.body, repo: { ...f.policy.body.repo, targetBranch: 'revised-target' } };
  const policy = changed ? { ...f.policy, body: policyBody, ref: { ...f.policy.ref, revision: 2, digest: canonicalDigest(policyBody) }, previous: f.policy.ref, sourceRefs: [approval.id] } : f.policy;
  if (changed) index = applyContractEvent(index, { type: 'contract/policy-approved', chainId: f.chainId, policy, approval });
  const body = { ...f.plan.body, policyRef: policy.ref };
  const plan = { ...f.plan, body, ref: { ...f.plan.ref, revision: 2, digest: canonicalDigest(body) }, previous: f.plan.ref };
  index = applyContractEvent(index, { type: 'contract/plan-proposed', chainId: f.chainId, plan, producerTaskId: 'p' });
  const event = { type: 'contract/revision-approved' as const, chainId: f.chainId, candidateRef: candidate.ref, approval, newPolicyRef: policy.ref, newPlanRef: plan.ref };
  for (const bad of [{ ...event, candidateRef: { ...candidate.ref, digest: 'e'.repeat(64) } }, { ...event, newPlanRef: f.plan.ref }, { ...event, approval: { ...approval, context: { ...approval.context, taskId: 'wrong' } } }]) expect(() => applyContractEvent(index, bad)).toThrow();
  const approved = applyContractEvent(index, event);
  expect(approved.active).toEqual(before.active);
  expect(applyContractEvent(approved, event)).toEqual(approved);
  expect(() => applyContractEvent(approved, { ...event, approval: { ...approval, requestId: 'other' } })).toThrow();
  const final = applyContractEvent(approved, { ...adoption, planRef: plan.ref, expectedPlanRef: f.plan.ref });
  expect(final.active.get(f.chainId)).toEqual({ policyRef: policy.ref, planRef: plan.ref });
  expect(resolveContract(final, f.chainId).ok).toBe(true);
  const originalProposal = { type: 'contract/plan-proposed' as const, chainId: f.chainId, plan: f.plan, producerTaskId: 'p' };
  expect(applyContractEvent(final, originalProposal)).toEqual(final);
  expect(() => applyContractEvent(final, { ...originalProposal, producerTaskId: 'other' })).toThrow();
  if (changed) expect(() => applyContractEvent(final, { ...originalProposal, plan: { ...f.plan, body: { ...f.plan.body, policyRef: policy.ref } } })).toThrow();

  expect(() => applyContractEvent(withReplacement, { ...adoption, planRef: replacement.ref, expectedPlanRef: f.plan.ref })).toThrow();
  expect(before.policies.get(`${f.policy.ref.id}:1`)).toEqual(f.policy);
 } finally { await f.dispose(); }
});

it('preserves pending execution intent and allows only forward checkpoints', async () => {
 const f = contractFixture();
 try {
  const request = { request: { requestId: 'pending-a', chainId: f.chainId, taskId: 'task-a', itemId: f.item.id, origin: 'd-gate' as const, expectedPolicyRef: f.policy.ref, expectedPlanRef: f.plan.ref, selectedFiles: [] }, argv: ['npm', ...f.item.argv], cwd: f.tempDir, command: 'npm test', sourceArtifacts: [], selectedFiles: [], environmentRef: f.run.stdout };
  const event = { type: 'contract/run-requested' as const, chainId: f.chainId, request, before: f.code, requestedAt: 1, effectiveTimeoutMs: 1000 };
  const next = applyContractEvent(f.index, event);
  const pending = next.pendingRuns.get('pending-a')!;
  expect(pending).toEqual({ request, before: f.code, requestedAt: 1, effectiveTimeoutMs: 1000, state: 'requested' });
  expect(f.index.pendingRuns.size).toBe(0);
  expect(applyContractEvent(next, event)).toEqual(next);
  for (const change of [{ requestedAt: 2 }, { effectiveTimeoutMs: 0 }, { chainId: 'other' }, { extra: true }]) expect(() => applyContractEvent(next, { ...event, ...change })).toThrow();
  const checkpoint = { type: 'contract/run-checkpoint' as const, chainId: f.chainId, pending: { ...pending, state: 'running' as const } };
  const running = applyContractEvent(next, checkpoint);
  expect(applyContractEvent(running, checkpoint)).toEqual(running);
  expect(applyContractEvent(running, event)).toEqual(running);
  expect(() => applyContractEvent(running, { ...checkpoint, pending })).toThrow();
  expect(() => applyContractEvent(next, { ...checkpoint, pending: { ...checkpoint.pending, requestedAt: 2 } })).toThrow();
  expect(() => applyContractEvent(next, { ...checkpoint, pending: { ...checkpoint.pending, request: { ...request, command: 'changed' } } })).toThrow();
  const interrupted = applyContractEvent(running, { ...checkpoint, pending: { ...pending, state: 'interrupted' } });
  expect(interrupted.runs.size).toBe(0);
  expect(() => applyContractEvent(interrupted, checkpoint)).toThrow();
 } finally { await f.dispose(); }
});

it('records only a matching running intent and preserves completed evidence on replay', async () => {
 const f = contractFixture();
 try {
  const request = { request: { requestId: f.run.requestId, chainId: f.chainId, taskId: f.run.taskId, itemId: f.item.id, origin: f.run.origin, expectedPolicyRef: f.policy.ref, expectedPlanRef: f.plan.ref, selectedFiles: [] }, argv: f.run.argv, cwd: f.run.cwd, command: 'npm test', sourceArtifacts: [], selectedFiles: [], environmentRef: f.run.stdout };
  const requested = applyContractEvent(f.index, { type: 'contract/run-requested', chainId: f.chainId, request, before: f.code, requestedAt: 1, effectiveTimeoutMs: 1000 });
  const pending = requested.pendingRuns.get(f.run.requestId)!;
  const running = applyContractEvent(requested, { type: 'contract/run-checkpoint', chainId: f.chainId, pending: { ...pending, state: 'running' } });
  const event = { type: 'contract/run-recorded' as const, chainId: f.chainId, run: f.run };
  const recorded = applyContractEvent(running, event);
  expect(recorded.runs.get(f.run.id)).toEqual(f.run);
  expect(running.runs.size).toBe(0);
  expect(recorded.pendingRuns).toEqual(running.pendingRuns);
  expect(applyContractEvent(recorded, event)).toEqual(recorded);
  expect(() => applyContractEvent(requested, event)).toThrow();
  expect(() => applyContractEvent(f.index, event)).toThrow();
  for (const change of [{ requestId: 'missing' }, { taskId: 'other' }, { sessionId: '' }, { chainId: 'other' }, { policyRef: { ...f.policy.ref, revision: 2 } }, { argv: ['other'] }, { cwd: '/other' }, { before: { ...f.code, inputDigest: 'f'.repeat(64) } }, { after: { ...f.code, worktreeDir: '/other' } }, { endedAt: 0 }]) expect(() => applyContractEvent(running, { ...event, run: { ...f.run, ...change } })).toThrow();
  expect(() => applyContractEvent(recorded, { ...event, run: { ...f.run, sessionId: 'other' } })).toThrow();
  expect(() => applyContractEvent(recorded, { ...event, run: { ...f.run, id: 'second' } })).toThrow();
  const incompleteRun = { ...f.run, stdout: { ...f.run.stdout, complete: false }, stderr: { ...f.run.stderr, complete: false }, after: { ...f.run.after, inputCoverage: 'partial' as const, inputs: [{ ...f.run.stdout, complete: false }] } };
  const incomplete = applyContractEvent(running, { ...event, run: incompleteRun });
  expect(incomplete.runs.get(f.run.id)).toEqual(incompleteRun);
  expect(incomplete.runs.get(f.run.id)!.after.inputs[0]!.complete).toBe(false);
  expect(applyContractEvent(incomplete, { ...event, run: incompleteRun })).toEqual(incomplete);

  for (const process of [
   { ...f.run.process, exitCode: 1 },
   { ...f.run.process, exitCode: null, timedOut: true },
   { ...f.run.process, exitCode: null, aborted: true },
   { ...f.run.process, exitCode: null, infrastructureError: 'spawn failed' },
  ]) {
   const failedEvent = { ...event, run: { ...f.run, process } };
   const failed = applyContractEvent(running, failedEvent);
   expect(failed.runs.get(f.run.id)).toEqual(failedEvent.run);
   expect(failed.runs.get(f.run.id)!.process).toEqual(process);
   expect(applyContractEvent(failed, failedEvent)).toEqual(failed);
   expect(running.runs.size).toBe(0);
  }
  const interrupted = applyContractEvent(running, { type: 'contract/run-checkpoint', chainId: f.chainId, pending: { ...pending, state: 'interrupted' } });
  const snapshot = structuredClone(interrupted);
  expect(() => applyContractEvent(interrupted, event)).toThrow();
  expect(interrupted).toEqual(snapshot);
  expect(interrupted.runs.size).toBe(0);
  expect(interrupted.pendingRuns.get(f.run.requestId)!.state).toBe('interrupted');

 } finally { await f.dispose(); }
});

it('accepts a lost-observation reconciliation source and rejects an unknown source', async () => {
 const f = contractFixture();
 try {
  let index = applyContractEvent(emptyContractIndex(), { type: 'contract/policy-approved', chainId: f.chainId, policy: f.policy, approval: f.index.approvals.get('approval-a')! });
  index = applyContractEvent(index, { type: 'contract/plan-proposed', chainId: f.chainId, plan: f.plan, producerTaskId: 'p-task' });
  index = applyContractEvent(index, { type: 'contract/plan-adopted', chainId: f.chainId, planRef: f.plan.ref, expectedPolicyRef: f.policy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'], budgetSnapshot: { 'obligation-a': 3 }, obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved-obligation'] }] });
  const request = { request: { requestId: f.run.requestId, chainId: f.chainId, taskId: f.run.taskId, itemId: f.item.id, origin: 'd-gate' as const, expectedPolicyRef: f.policy.ref, expectedPlanRef: f.plan.ref, selectedFiles: [] }, argv: f.run.argv, cwd: f.run.cwd, command: 'npm test', sourceArtifacts: [], selectedFiles: [], environmentRef: f.run.stdout };
  index = applyContractEvent(index, { type: 'contract/run-requested', chainId: f.chainId, request, before: f.code, requestedAt: 1, effectiveTimeoutMs: 1000 });
  index = applyContractEvent(index, { type: 'contract/run-checkpoint', chainId: f.chainId, pending: { ...index.pendingRuns.get(f.run.requestId)!, state: 'running' } });
  const interrupted = applyContractEvent(index, { type: 'contract/run-checkpoint', chainId: f.chainId, pending: { ...index.pendingRuns.get(f.run.requestId)!, state: 'interrupted' } });
  const runtimeIdentity = { target: { kind: 'task' as const, chainId: f.chainId, taskId: f.run.taskId }, roundId: 'round-a', attemptId: 'attempt-a', sessionId: f.run.sessionId };
  const event = {
   type: 'contract/run-reconciled' as const, chainId: f.chainId,
   run: { ...f.run, startedAt: 1, endedAt: 2 },
   reconciliation: {
    requestId: f.run.requestId, runtimeIdentity, windowIds: ['window-a'], runId: f.run.id,
    source: 'host-observation-lost' as const,
    evidence: [
     { id: `${f.run.id}:stdout`, kind: 'stdout' as const, artifact: f.run.stdout },
     { id: `${f.run.id}:stderr`, kind: 'stderr' as const, artifact: f.run.stderr },
    ],
    observedAt: 2,
   },
  };
  const next = applyContractEvent(interrupted, event);
  expect(next.runs.get(f.run.id)?.id).toBe(f.run.id);
  expect(() => applyContractEvent(interrupted, {
   ...event, reconciliation: { ...event.reconciliation, source: 'invented' as never },
  })).toThrow();
 } finally { await f.dispose(); }
});

it('projects immutable assessments without debiting failure budgets', async () => {
 const f = contractFixture();
 try {
  f.index.runs.set(f.run.id, f.run);
  const assessment = { id: 'assessment-a', runId: f.run.id, category: 'satisfied' as const, producer: 'agent-analysis' as const, failureObligationIds: [], authorTaskId: f.run.taskId, authorSessionId: f.run.sessionId, caseCount: 1, observedFiles: [], evidenceRefs: [{ id: 'evidence', artifact: f.run.stdout }], explanation: 'Reviewed output' };
  const event = { type: 'contract/run-assessed' as const, chainId: f.chainId, assessment };
  expect(() => applyContractEvent(f.index, { ...event, assessment: { ...assessment, category: 'true-test-failure', failureObligationIds: [] } })).toThrow();
  const next = applyContractEvent(f.index, event);
  expect(next.assessments.get(assessment.id)).toEqual(assessment);
  expect(applyContractEvent(next, event)).toEqual(next);
  expect(next.failureLedger).toEqual(f.index.failureLedger);
  expect(applyContractEvent(next, { ...event, assessment: { ...assessment, id: 'second' } }).assessments.size).toBe(2);
  expect(() => applyContractEvent(next, { ...event, assessment: { ...assessment, explanation: 'Changed' } })).toThrow();
  expect(() => applyContractEvent(next, { ...event, chainId: 'other' })).toThrow();
  for (const change of [{ runId: 'missing' }, { caseCount: -1 }, { caseCount: 1.5 }, { failureObligationIds: ['unknown'] }, { observedFiles: [1] }, { producer: ['agent-analysis'] }, { category: ['satisfied'] }, { evidenceRefs: [{ id: '', artifact: f.run.stdout }] }]) {
   expect(() => applyContractEvent(f.index, { ...event, assessment: { ...assessment, ...change } } as unknown as Parameters<typeof applyContractEvent>[1])).toThrow();
  }
 } finally { await f.dispose(); }
});

it('replays bound failure evidence and rejects contradictory completion checkpoints', async () => {
 const f = contractFixture();
 try {
  let index = applyContractEvent(emptyContractIndex(), { type: 'contract/policy-approved', chainId: f.chainId, policy: f.policy, approval: f.index.approvals.get('approval-a')! });
  index = applyContractEvent(index, { type: 'contract/plan-proposed', chainId: f.chainId, plan: f.plan, producerTaskId: 'p-task' });
  index = applyContractEvent(index, { type: 'contract/plan-adopted', chainId: f.chainId, planRef: f.plan.ref, expectedPolicyRef: f.policy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'], budgetSnapshot: { 'obligation-a': 3 }, obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['pt-pass'] }] });
  const request = { request: { requestId: f.run.requestId, chainId: f.chainId, taskId: f.run.taskId, itemId: f.item.id, origin: f.run.origin, expectedPolicyRef: f.policy.ref, expectedPlanRef: f.plan.ref, selectedFiles: [] }, argv: f.run.argv, cwd: f.run.cwd, command: 'npm test', sourceArtifacts: [], selectedFiles: [], environmentRef: f.run.stdout };
  index = applyContractEvent(index, { type: 'contract/run-requested', chainId: f.chainId, request, before: f.code, requestedAt: 1, effectiveTimeoutMs: 1000 });
  const pending = index.pendingRuns.get(f.run.requestId)!;
  index = applyContractEvent(index, { type: 'contract/run-checkpoint', chainId: f.chainId, pending: { ...pending, state: 'running' } });
  index = applyContractEvent(index, { type: 'contract/run-recorded', chainId: f.chainId, run: { ...f.run, process: { ...f.run.process, exitCode: 1 } } });
  const snapshot = structuredClone(index);
  const assessment = { id: 'true-failure', runId: f.run.id, category: 'true-test-failure' as const, producer: 'agent-analysis' as const, failureObligationIds: ['obligation-a'], authorTaskId: f.run.taskId, authorSessionId: f.run.sessionId, caseCount: 1, observedFiles: ['tests/a.test.ts'], evidenceRefs: [{ id: 'failure-evidence', artifact: f.run.stdout }], explanation: 'Assertion failed' };
  const event = { type: 'contract/run-assessed' as const, chainId: f.chainId, assessment };
  expect(applyContractEvent(index, event).assessments.get(assessment.id)).toEqual(assessment);
  expect(index).toEqual(snapshot);
  expect.soft(() => applyContractEvent(index, { ...event, assessment: { ...assessment, evidenceRefs: [] } })).toThrow();
  expect(index).toEqual(snapshot);
  expect.soft(() => applyContractEvent(index, { type: 'contract/run-checkpoint', chainId: f.chainId, pending: { ...pending, state: 'interrupted' } })).toThrow();
  expect(index).toEqual(snapshot);
  expect(() => applyContractEvent(index, { ...event, assessment: { ...assessment, failureObligationIds: ['outside'] } })).toThrow();
  expect(index).toEqual(snapshot);
  const unbound = structuredClone(index); unbound.obligationBindings.clear(); const unboundSnapshot = structuredClone(unbound);
  expect(() => applyContractEvent(unbound, event)).toThrow();
  expect(unbound).toEqual(unboundSnapshot);
 } finally { await f.dispose(); }
});

async function recoveryFixture() {
 const f = contractFixture();
 let index = applyContractEvent(emptyContractIndex(), { type: 'contract/policy-approved', chainId: f.chainId, policy: f.policy, approval: f.index.approvals.get('approval-a')! });
 index = applyContractEvent(index, { type: 'contract/plan-proposed', chainId: f.chainId, plan: f.plan, producerTaskId: 'p' });
 const initialAdoption = { type: 'contract/plan-adopted' as const, chainId: f.chainId, planRef: f.plan.ref, expectedPolicyRef: f.policy.ref, expectedPlanRef: null, basisRefs: ['pt'], budgetSnapshot: { 'obligation-a': 3 }, obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['pt'] }] };
 index = applyContractEvent(index, initialAdoption);

 const digest = 'd'.repeat(64);
 const taskId = 'task-recovery';
 const candidate = { id: 'candidate-recovery', ref: { id: 'candidate-recovery', revision: 1, digest }, artifact: { path: 'immutable/candidate-recovery.json', sha256: digest, mediaType: 'application/json', complete: true }, requestingTaskId: taskId, policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: digest };
 const requestEvent = { type: 'contract/revision-requested' as const, chainId: f.chainId, taskId, candidate, oldRefs: { policyRef: f.policy.ref, planRef: f.plan.ref }, codeDigest: digest };
 index = applyContractEvent(index, requestEvent);
 const requestedIndex = index;

 const approval = { id: 'approval-recovery', requestId: 'approval-request-recovery', candidateDigest: digest, context: { kind: 'amendment' as const, chainId: f.chainId, taskId, policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: digest }, decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 3 };
 const revisedPlanBody = { ...f.plan.body, policyRef: f.policy.ref };
 const revisedPlan = { ...f.plan, body: revisedPlanBody, ref: { ...f.plan.ref, revision: 2, digest: canonicalDigest(revisedPlanBody) }, previous: f.plan.ref };
 const revisedPlanProposal = { type: 'contract/plan-proposed' as const, chainId: f.chainId, plan: revisedPlan, producerTaskId: 'p' };
 index = applyContractEvent(index, revisedPlanProposal);
 const approvalEvent = { type: 'contract/revision-approved' as const, chainId: f.chainId, candidateRef: candidate.ref, approval, newPolicyRef: f.policy.ref, newPlanRef: revisedPlan.ref };
 index = applyContractEvent(index, approvalEvent);
 const approvedIndex = index;
 const revisedAdoption = { ...initialAdoption, planRef: revisedPlan.ref, expectedPlanRef: f.plan.ref };
 index = applyContractEvent(index, revisedAdoption);
 return { f, candidate, taskId, requestEvent, requestedIndex, approval, revisedPlan, revisedPlanProposal, approvalEvent, approvedIndex, revisedAdoption, adoptedIndex: index, dispose: f.dispose };
}

it('replays recovery checkpoints from requested through either terminal outcome', async () => {
 const f = await recoveryFixture();
 try {
  const { chainId } = f.f;
  const requested = { type: 'contract/recovery-checkpoint' as const, chainId, checkpoint: { requestId: 'recovery-a', taskId: f.taskId, step: 'requested' as const, candidateRef: f.candidate.ref, errorRef: null } };
  const requestedIndex = applyContractEvent(f.requestedIndex, requested);
  expect(requestedIndex.recoveries.get('recovery-a')).toEqual(requested.checkpoint);
  expect(f.requestedIndex.recoveries.size).toBe(0);
  expect(applyContractEvent(requestedIndex, requested)).toEqual(requestedIndex);

  const approved = { ...requested, checkpoint: { ...requested.checkpoint, step: 'approved' as const } };
  const approvedWithRecovery = applyContractEvent(applyContractEvent(requestedIndex, f.revisedPlanProposal), f.approvalEvent);
  const approvedIndex = applyContractEvent(approvedWithRecovery, approved);
  expect(approvedIndex.recoveries.get('recovery-a')).toEqual(approved.checkpoint);
  expect(applyContractEvent(approvedIndex, approved)).toEqual(approvedIndex);

  const rebound = { ...requested, checkpoint: { ...requested.checkpoint, step: 'rebound' as const } };
  const beforeAdoption = structuredClone(approvedIndex);
  expect(() => applyContractEvent(approvedIndex, rebound)).toThrow();
  expect(approvedIndex).toEqual(beforeAdoption);

  const adoptedWithCheckpoint = applyContractEvent(approvedIndex, f.revisedAdoption);
  expect(adoptedWithCheckpoint.active.get(chainId)).toEqual({ policyRef: f.f.policy.ref, planRef: f.revisedPlan.ref });
  const reboundIndex = applyContractEvent(adoptedWithCheckpoint, rebound);
  expect(reboundIndex.recoveries.get('recovery-a')).toEqual(rebound.checkpoint);
  const ready = { ...requested, checkpoint: { ...requested.checkpoint, step: 'ready' as const } };
  const readyIndex = applyContractEvent(reboundIndex, ready);
  expect(readyIndex.recoveries.get('recovery-a')).toEqual(ready.checkpoint);

  const activated = { ...requested, checkpoint: { ...requested.checkpoint, step: 'activated' as const } };
  const activatedIndex = applyContractEvent(readyIndex, activated);
  expect(activatedIndex.recoveries.get('recovery-a')).toEqual(activated.checkpoint);
  expect(applyContractEvent(activatedIndex, activated)).toEqual(activatedIndex);
  expect(Object.keys(activatedIndex.recoveries.get('recovery-a')!)).toEqual(['requestId', 'taskId', 'step', 'candidateRef', 'errorRef']);

  const failed = { ...requested, checkpoint: { ...requested.checkpoint, step: 'activation-failed' as const, errorRef: 'artifact://activation-error' } };
  const failedIndex = applyContractEvent(readyIndex, failed);
  expect(failedIndex.recoveries.get('recovery-a')).toEqual(failed.checkpoint);
  expect(applyContractEvent(failedIndex, failed)).toEqual(failedIndex);
 } finally { await f.dispose(); }
});

it('rejects unbound recovery identity, unconsumed approval and invalid checkpoint transitions without mutation', async () => {
 const f = await recoveryFixture();
 try {
  const { chainId } = f.f;
  const requested = { type: 'contract/recovery-checkpoint' as const, chainId, checkpoint: { requestId: 'recovery-a', taskId: f.taskId, step: 'requested' as const, candidateRef: f.candidate.ref, errorRef: null } };
  const assertRejectedUnchanged = (index: ReturnType<typeof emptyContractIndex>, event: Parameters<typeof applyContractEvent>[1]) => {
   const before = structuredClone(index);
   expect(() => applyContractEvent(index, event)).toThrow();
   expect(index).toEqual(before);
  };

  assertRejectedUnchanged(emptyContractIndex(), requested);
  assertRejectedUnchanged(f.requestedIndex, { ...requested, checkpoint: { ...requested.checkpoint, taskId: 'other-task' } });
  assertRejectedUnchanged(f.requestedIndex, { ...requested, checkpoint: { ...requested.checkpoint, candidateRef: { ...f.candidate.ref, digest: 'e'.repeat(64) } } });
  assertRejectedUnchanged(f.requestedIndex, { ...requested, chainId: 'other-chain' });
  assertRejectedUnchanged(f.requestedIndex, { ...requested, checkpoint: { ...requested.checkpoint, errorRef: 'unexpected-error' } });
  assertRejectedUnchanged(f.requestedIndex, { ...requested, checkpoint: { ...requested.checkpoint, extra: true } } as unknown as Parameters<typeof applyContractEvent>[1]);

  const requestedIndex = applyContractEvent(f.requestedIndex, requested);
  const changedIdentity = applyContractEvent(f.requestedIndex, requested);
  assertRejectedUnchanged(changedIdentity, { ...requested, checkpoint: { ...requested.checkpoint, taskId: 'different-task' } });
  assertRejectedUnchanged(changedIdentity, { ...requested, checkpoint: { ...requested.checkpoint, candidateRef: { ...f.candidate.ref, revision: 2 } } });
  const otherDigest = 'e'.repeat(64);
  const otherCandidate = { ...f.candidate, id: 'candidate-other', ref: { ...f.candidate.ref, id: 'candidate-other', digest: otherDigest }, artifact: { ...f.candidate.artifact, path: 'immutable/candidate-other.json', sha256: otherDigest }, requestingTaskId: 'task-other', codeDigest: otherDigest };
  const otherRequest = { ...f.requestEvent, taskId: 'task-other', candidate: otherCandidate, codeDigest: otherDigest };
  const bothCandidates = applyContractEvent(f.requestedIndex, otherRequest);
  const firstRecovery = applyContractEvent(bothCandidates, requested);
  assertRejectedUnchanged(firstRecovery, { ...requested, checkpoint: { ...requested.checkpoint, taskId: 'task-other', candidateRef: otherCandidate.ref } });
  assertRejectedUnchanged(requestedIndex, { ...requested, checkpoint: { ...requested.checkpoint, step: 'approved' as const } });

  const approved = { ...requested, checkpoint: { ...requested.checkpoint, step: 'approved' as const } };
  assertRejectedUnchanged(requestedIndex, approved);
  assertRejectedUnchanged(requestedIndex, { ...approved, checkpoint: { ...approved.checkpoint, candidateRef: { ...f.candidate.ref, digest: 'e'.repeat(64) } } });

  const unapproved = applyContractEvent(f.approvedIndex, requested);
  const binding = unapproved.revisionApprovals.get(f.candidate.id);
  if (!binding) throw new Error('Expected revision approval fixture');
  unapproved.revisionApprovals.delete(f.candidate.id);
  assertRejectedUnchanged(unapproved, approved);
  const unconsumed = applyContractEvent(f.approvedIndex, requested);
  unconsumed.consumedApprovals.delete(f.approval.id);
  assertRejectedUnchanged(unconsumed, approved);

  const approvedIndex = applyContractEvent(applyContractEvent(f.approvedIndex, requested), approved);
  assertRejectedUnchanged(approvedIndex, { ...requested, checkpoint: { ...requested.checkpoint, step: 'requested' as const } });
  const rebound = { ...requested, checkpoint: { ...requested.checkpoint, step: 'rebound' as const } };
  assertRejectedUnchanged(approvedIndex, { ...requested, checkpoint: { ...requested.checkpoint, step: 'ready' as const } });
  const activeMismatch = applyContractEvent(approvedIndex, f.revisedAdoption);
  activeMismatch.active.set(chainId, { policyRef: f.f.policy.ref, planRef: f.f.plan.ref });
  const activeMismatchSnapshot = structuredClone(activeMismatch);
  expect(() => applyContractEvent(activeMismatch, rebound)).toThrow();
  expect(activeMismatch).toEqual(activeMismatchSnapshot);
  const adoptedWithCheckpoint = applyContractEvent(approvedIndex, f.revisedAdoption);
  const reboundIndex = applyContractEvent(adoptedWithCheckpoint, rebound);
  const ready = { ...requested, checkpoint: { ...requested.checkpoint, step: 'ready' as const } };
  const readyMismatch = structuredClone(reboundIndex);
  readyMismatch.active.set(chainId, { policyRef: f.f.policy.ref, planRef: f.f.plan.ref });
  const readyMismatchSnapshot = structuredClone(readyMismatch);
  expect(() => applyContractEvent(readyMismatch, ready)).toThrow();
  expect(readyMismatch).toEqual(readyMismatchSnapshot);
  const readyIndex = applyContractEvent(reboundIndex, ready);
  const activated = { ...requested, checkpoint: { ...requested.checkpoint, step: 'activated' as const } };
  const activatedMismatch = structuredClone(readyIndex);
  activatedMismatch.active.set(chainId, { policyRef: f.f.policy.ref, planRef: f.f.plan.ref });
  const activatedMismatchSnapshot = structuredClone(activatedMismatch);
  expect(() => applyContractEvent(activatedMismatch, activated)).toThrow();
  expect(activatedMismatch).toEqual(activatedMismatchSnapshot);
  assertRejectedUnchanged(readyIndex, { ...requested, checkpoint: { ...requested.checkpoint, step: 'activation-failed' as const, errorRef: '   ' } });
  assertRejectedUnchanged(readyIndex, { ...requested, checkpoint: { ...requested.checkpoint, step: 'activated' as const, errorRef: 'unexpected-error' } });
  assertRejectedUnchanged(readyIndex, { ...requested, checkpoint: { ...requested.checkpoint, step: 'activation-failed' as const } });
  assertRejectedUnchanged(readyIndex, { ...requested, checkpoint: { ...requested.checkpoint, step: 'activated' as const, status: 'running' } } as unknown as Parameters<typeof applyContractEvent>[1]);

  const failed = applyContractEvent(readyIndex, { ...requested, checkpoint: { ...requested.checkpoint, step: 'activation-failed' as const, errorRef: 'artifact://activation-error' } });
  assertRejectedUnchanged(failed, rebound);
  assertRejectedUnchanged(failed, { ...requested, checkpoint: { ...requested.checkpoint, step: 'ready' as const } });
 } finally { await f.dispose(); }
});

it('rejects a recovery checkpoint when the stored consumed approval no longer matches its receipt', async () => {
 const f = await recoveryFixture();
 try {
  const requested = { type: 'contract/recovery-checkpoint' as const, chainId: f.f.chainId, checkpoint: { requestId: 'recovery-a', taskId: f.taskId, step: 'requested' as const, candidateRef: f.candidate.ref, errorRef: null } };
  const requestedIndex = applyContractEvent(f.approvedIndex, requested);
  const corrupted = structuredClone(requestedIndex);
  const storedApproval = corrupted.approvals.get(f.approval.id);
  if (!storedApproval) throw new Error('Expected persisted approval receipt');
  corrupted.approvals.set(f.approval.id, { ...storedApproval, requestId: 'replacement-request' });

  const approved = { ...requested, checkpoint: { ...requested.checkpoint, step: 'approved' as const } };
  expect(() => applyContractEvent(corrupted, approved)).toThrow('Invalid contract event');
 } finally { await f.dispose(); }
});

it('approves one exact correction receipt only for existing unvoided failure debits', async () => {
 const f = contractFixture();
 try {
  const addDebit = (id: string, chainId = f.chainId, obligationId = 'obligation-a', index = f.index) => {
   const runId = `run-${id}`;
   const assessmentId = `assessment-${id}`;
   const evidenceId = `evidence-${id}`;
   const run = { ...f.run, id: runId, requestId: `request-${id}` };
   const assessment = { id: assessmentId, runId, category: 'true-test-failure' as const, producer: 'agent-analysis' as const, failureObligationIds: [obligationId], authorTaskId: run.taskId, authorSessionId: run.sessionId, caseCount: 1, observedFiles: ['tests/a.test.ts'], evidenceRefs: [{ id: evidenceId, artifact: run.stdout }], explanation: 'Verified assertion failure' };
   const debit = { ...f.failure, id, chainId, obligationId, runId, action: 'debit' as const, debitId: null, assessmentId, basisRefs: [evidenceId], correctionApprovalId: null };
   index.runs.set(runId, run);
   index.assessments.set(assessmentId, assessment);
   index.failureLedger.set(id, debit);
   index.obligationBindings.set(`${chainId}:${run.planRef.id}:${run.planRef.revision}:${run.itemId}`, { itemId: run.itemId, obligationIds: [obligationId], basisRefs: ['approved-obligation'] });
   return debit;
  };
  const debit = addDebit('debit-a');
  const secondDebit = addDebit('debit-b');
  const receipt = {
   id: 'correction-approval-a', requestId: 'correction-request-a', candidateDigest: 'a'.repeat(64),
   context: { kind: 'budget-correction' as const, chainId: f.chainId, obligationId: 'obligation-a', debitIds: [debit.id, secondDebit.id] },
   decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 5,
  };
  const event = { type: 'contract/failure-correction-approved' as const, chainId: f.chainId, approval: receipt, debitIds: [debit.id, secondDebit.id] };
  const before = structuredClone(f.index);
  const approved = applyContractEvent(f.index, event);
  expect(approved.approvals.get(receipt.id)).toEqual(receipt);
  expect(approved.consumedApprovals.has(receipt.id)).toBe(true);
  expect(approved.consumedApprovals.get(receipt.id)).toBe(canonicalDigest(receipt));
  expect(f.index).toEqual(before);
  expect(applyContractEvent(approved, event)).toEqual(approved);

  const snapshot = structuredClone(approved);
  const changedReceipt = { ...receipt, candidateDigest: 'b'.repeat(64) };
  expect(() => applyContractEvent(approved, { ...event, approval: changedReceipt })).toThrow();
  expect(approved).toEqual(snapshot);

  const incorrectlyBound = structuredClone(f.index);
  incorrectlyBound.obligationBindings.set(`${f.chainId}:${f.plan.ref.id}:${f.plan.ref.revision}:${f.item.id}`, { itemId: f.item.id, obligationIds: ['other-obligation'], basisRefs: ['approved-obligation'] });
  const incorrectlyBoundSnapshot = structuredClone(incorrectlyBound);
  const incorrectlyBoundReceipt = { ...receipt, id: 'approval-incorrect-binding', requestId: 'request-incorrect-binding', context: { ...receipt.context, debitIds: [debit.id] } };
  expect(() => applyContractEvent(incorrectlyBound, { ...event, approval: incorrectlyBoundReceipt, debitIds: [debit.id] })).toThrow();
  expect(incorrectlyBound).toEqual(incorrectlyBoundSnapshot);

  const unbound = structuredClone(f.index);
  unbound.obligationBindings.delete(`${f.chainId}:${f.plan.ref.id}:${f.plan.ref.revision}:${f.item.id}`);
  const unboundSnapshot = structuredClone(unbound);
  const unboundReceipt = { ...receipt, id: 'approval-unbound', requestId: 'request-unbound', context: { ...receipt.context, debitIds: [debit.id] } };
  expect(() => applyContractEvent(unbound, { ...event, approval: unboundReceipt, debitIds: [debit.id] })).toThrow();
  expect(unbound).toEqual(unboundSnapshot);

  const malformedEvents = [
   { ...event, extra: true },
   { ...event, debitIds: [debit.id] },
   { ...event, debitIds: [secondDebit.id, debit.id] },
   { ...event, debitIds: [] },
   { ...event, debitIds: [debit.id, debit.id], approval: { ...receipt, context: { ...receipt.context, debitIds: [debit.id, debit.id] } } },
   { ...event, approval: { ...receipt, context: { ...receipt.context, chainId: 'other-chain' } } },
   { ...event, approval: { ...receipt, context: { ...receipt.context, obligationId: 'other-obligation' } } },
   { ...event, approval: { ...receipt, candidateDigest: 'not-a-digest' } },
   { ...event, approval: { ...receipt, source: 'forged-user-ui' } },
   { ...event, approval: { ...receipt, decision: 'rejected' } },
   { ...event, approval: { ...receipt, answeredAt: Number.NaN } },
   { ...event, approval: { ...receipt, extra: true } },
   { ...event, approval: { ...receipt, context: { ...receipt.context, extra: true } } },
  ];
  for (const malformed of malformedEvents) {
   const unchanged = structuredClone(f.index);
   expect(() => applyContractEvent(f.index, malformed as unknown as Parameters<typeof applyContractEvent>[1])).toThrow();
   expect(f.index).toEqual(unchanged);
  }

  for (const invalidDebit of [
   'missing-debit',
   'cross-chain-debit',
   'cross-obligation-debit',
   'voided-debit',
  ]) {
   const invalidIndex = structuredClone(f.index);
   if (invalidDebit === 'cross-chain-debit') addDebit('other-chain-debit', 'other-chain', 'obligation-a', invalidIndex);
   if (invalidDebit === 'cross-obligation-debit') addDebit('other-obligation-debit', f.chainId, 'other-obligation', invalidIndex);
   if (invalidDebit === 'voided-debit') invalidIndex.failureLedger.set('void-debit-a', { ...debit, id: 'void-debit-a', action: 'void', debitId: debit.id, correctionApprovalId: 'prior-approval' });
   const selectedId = invalidDebit === 'missing-debit' ? 'missing-debit' : invalidDebit === 'cross-chain-debit' ? 'other-chain-debit' : invalidDebit === 'cross-obligation-debit' ? 'other-obligation-debit' : debit.id;
   const badReceipt = { ...receipt, id: `approval-${invalidDebit}`, requestId: `request-${invalidDebit}`, context: { ...receipt.context, debitIds: [selectedId] } };
   const badEvent = { ...event, approval: badReceipt, debitIds: [selectedId] };
   const unchanged = structuredClone(invalidIndex);
   expect(() => applyContractEvent(invalidIndex, badEvent)).toThrow();
   expect(invalidIndex).toEqual(unchanged);
  }

  const consumed = structuredClone(f.index);
  consumed.consumedApprovals.set('already-consumed', 'receipt-digest');
  const consumedReceipt = { ...receipt, id: 'already-consumed', requestId: 'fresh-request', context: { ...receipt.context, debitIds: [debit.id] } };
  const consumedSnapshot = structuredClone(consumed);
  expect(() => applyContractEvent(consumed, { ...event, approval: consumedReceipt, debitIds: [debit.id] })).toThrow();
  expect(consumed).toEqual(consumedSnapshot);
 } finally { await f.dispose(); }
});

it('records one evidence-backed d-gate debit from the projected run and assessment', async () => {
 const f = contractFixture();
 try {
  const ready = failureReadyIndex(f);
  const before = structuredClone(ready.index);
  const projected = applyContractEvent(ready.index, ready.event);
  expect(projected.failureLedger.get(ready.entry.id)).toEqual(ready.entry);
  expect(projected.budgetLimits.get(`${f.chainId}:obligation-a`)).toBe(3);
  expect(projected.assessments.get(ready.assessment.id)?.producer).toBe('agent-analysis');
  expect(projected.approvals).toEqual(before.approvals);
  expect(projected.consumedApprovals).toEqual(before.consumedApprovals);
  expect(ready.index).toEqual(before);
  expect(applyContractEvent(projected, ready.event)).toEqual(projected);
  expect(projected.failureLedger.get(ready.entry.id)).toEqual(ready.entry);
 } finally { await f.dispose(); }
});

it('rejects a debit when its saved obligation budget is zero without mutation', async () => {
 const f = contractFixture();
 try {
  const ready = failureReadyIndex(f);
  ready.index.budgetLimits.set(`${f.chainId}:obligation-a`, 0);
  const before = structuredClone(ready.index);
  expect(() => applyContractEvent(ready.index, ready.event)).toThrow();
  expect(ready.index).toEqual(before);
 } finally { await f.dispose(); }
});

it('rejects debits without an unambiguous true failure, frozen binding, and saved budget', async () => {
 const f = contractFixture();
 try {
  const cases: Array<(ready: ReturnType<typeof failureReadyIndex>) => void> = [
   ready => ready.index.runs.set(ready.run.id, { ...ready.run, origin: 'red-capture' }),
   ready => ready.index.runs.set(ready.run.id, { ...ready.run, process: { ...ready.run.process, exitCode: 0 } }),
   ready => ready.index.runs.set(ready.run.id, { ...ready.run, process: { ...ready.run.process, exitCode: null } }),
   ready => ready.index.runs.set(ready.run.id, { ...ready.run, process: { ...ready.run.process, signal: 'SIGTERM' } }),
   ready => ready.index.runs.set(ready.run.id, { ...ready.run, process: { ...ready.run.process, timedOut: true } }),
   ready => ready.index.runs.set(ready.run.id, { ...ready.run, process: { ...ready.run.process, aborted: true } }),
   ready => ready.index.runs.set(ready.run.id, { ...ready.run, process: { ...ready.run.process, infrastructureError: 'runner failed' } }),
   ready => ready.index.runs.set(ready.run.id, { ...ready.run, after: { ...ready.run.after, inputDigest: 'f'.repeat(64) } }),
   ready => ready.index.runs.set(ready.run.id, { ...ready.run, after: { ...ready.run.after, inputCoverage: 'partial' } }),
   ready => ready.index.active.set(f.chainId, { policyRef: ready.run.policyRef, planRef: { ...ready.run.planRef, revision: 2 } }),
   ready => ready.index.assessments.set(ready.assessment.id, { ...ready.assessment, category: 'unknown', failureObligationIds: [] }),
   ready => ready.index.assessments.set(ready.assessment.id, { ...ready.assessment, category: 'expected-red', failureObligationIds: [] }),
   ready => ready.index.assessments.set(ready.assessment.id, { ...ready.assessment, category: 'infrastructure', failureObligationIds: [] }),
   ready => ready.index.assessments.set(ready.assessment.id, { ...ready.assessment, category: 'stale', failureObligationIds: [] }),
   ready => ready.index.assessments.set(ready.assessment.id, { ...ready.assessment, category: 'zero-tests', failureObligationIds: [] }),
   ready => ready.index.assessments.set(ready.assessment.id, { ...ready.assessment, caseCount: 0 }),
   ready => ready.index.runs.set(ready.run.id, { ...ready.run, obligationIds: ['other-obligation'] }),
   ready => ready.index.obligationBindings.set(`${f.chainId}:${ready.run.planRef.id}:${ready.run.planRef.revision}:${ready.run.itemId}`, { itemId: ready.run.itemId, obligationIds: ['other-obligation'], basisRefs: ['approved-obligation'] }),
   ready => ready.index.budgetLimits.delete(`${f.chainId}:obligation-a`),
  ];
  for (const alter of cases) {
   const ready = failureReadyIndex(f);
   alter(ready);
   const snapshot = structuredClone(ready.index);
   expect(() => applyContractEvent(ready.index, ready.event)).toThrow();
   expect(ready.index).toEqual(snapshot);
  }

  const wrongChain = failureReadyIndex(f);
  const wrongChainEvent = { ...wrongChain.event, chainId: 'other-chain' };
  expect(() => applyContractEvent(wrongChain.index, wrongChainEvent)).toThrow();
  const wrongObligation = failureReadyIndex(f);
  expect(() => applyContractEvent(wrongObligation.index, { ...wrongObligation.event, entry: { ...wrongObligation.entry, obligationId: 'other-obligation' } })).toThrow();
  const missingRun = failureReadyIndex(f);
  expect(() => applyContractEvent(missingRun.index, { ...missingRun.event, entry: { ...missingRun.entry, runId: 'missing-run' } })).toThrow();
  const missingAssessment = failureReadyIndex(f);
  expect(() => applyContractEvent(missingAssessment.index, { ...missingAssessment.event, entry: { ...missingAssessment.entry, assessmentId: 'missing-assessment' } })).toThrow();
  const emptyBasis = failureReadyIndex(f);
  expect(() => applyContractEvent(emptyBasis.index, { ...emptyBasis.event, entry: { ...emptyBasis.entry, basisRefs: [] } })).toThrow();
  const duplicateBasis = failureReadyIndex(f);
  expect(() => applyContractEvent(duplicateBasis.index, { ...duplicateBasis.event, entry: { ...duplicateBasis.entry, basisRefs: ['failure-output', 'failure-output'] } })).toThrow();
  const unrelatedBasis = failureReadyIndex(f);
  expect(() => applyContractEvent(unrelatedBasis.index, { ...unrelatedBasis.event, entry: { ...unrelatedBasis.entry, basisRefs: ['not-in-assessment'] } })).toThrow();
  const nonNullDebitId = failureReadyIndex(f);
  expect(() => applyContractEvent(nonNullDebitId.index, { ...nonNullDebitId.event, entry: { ...nonNullDebitId.entry, debitId: 'another-debit' } })).toThrow();
  const nonNullCorrection = failureReadyIndex(f);
  expect(() => applyContractEvent(nonNullCorrection.index, { ...nonNullCorrection.event, entry: { ...nonNullCorrection.entry, correctionApprovalId: 'asserted-approval' } })).toThrow();
  const incompleteEvidence = failureReadyIndex(f);
  incompleteEvidence.index.assessments.set(incompleteEvidence.assessment.id, { ...incompleteEvidence.assessment, evidenceRefs: [{ ...incompleteEvidence.assessment.evidenceRefs[0]!, artifact: { ...incompleteEvidence.run.stdout, complete: false } }] });
  expect(() => applyContractEvent(incompleteEvidence.index, incompleteEvidence.event)).toThrow();
  const duplicateEvidenceId = failureReadyIndex(f);
  duplicateEvidenceId.index.assessments.set(duplicateEvidenceId.assessment.id, { ...duplicateEvidenceId.assessment, evidenceRefs: [...duplicateEvidenceId.assessment.evidenceRefs, { ...duplicateEvidenceId.assessment.evidenceRefs[0]!, artifact: { ...duplicateEvidenceId.run.stderr } }] });
  expect(() => applyContractEvent(duplicateEvidenceId.index, duplicateEvidenceId.event)).toThrow();
 } finally { await f.dispose(); }
});

it('rejects a second debit for the same chain, obligation, and run, including a changed replay', async () => {
 const f = contractFixture();
 try {
  const ready = failureReadyIndex(f);
  const projected = applyContractEvent(ready.index, ready.event);
  const changedReplay = { ...ready.event, entry: { ...ready.entry, basisRefs: ['different-evidence'] } };
  expect(() => applyContractEvent(projected, changedReplay)).toThrow();
  const secondId = { ...ready.event, entry: { ...ready.entry, id: 'debit-b' } };
  expect(() => applyContractEvent(projected, secondId)).toThrow();
  expect(projected.failureLedger.size).toBe(1);
 } finally { await f.dispose(); }
});

it('appends a deterministic system void without erasing the debit or claiming approval', async () => {
 const f = contractFixture();
 try {
  const ready = failureReadyIndex(f);
  const debited = applyContractEvent(ready.index, ready.event);
  const voidEntry = { id: 'void-a', chainId: f.chainId, obligationId: 'obligation-a', runId: 'system-correction-run', action: 'void' as const, debitId: ready.entry.id, assessmentId: 'system-correction-assessment', basisRefs: ['correction-evidence'], correctionApprovalId: null };
  const event = { type: 'contract/failure-ledger-recorded' as const, chainId: f.chainId, entry: voidEntry };
  const before = structuredClone(debited);
  const corrected = applyContractEvent(debited, event);
  expect(corrected.failureLedger.get(ready.entry.id)).toEqual(ready.entry);
  expect(corrected.failureLedger.get(voidEntry.id)).toEqual(voidEntry);
  expect(corrected.failureLedger.size).toBe(2);
  expect(corrected.approvals).toEqual(before.approvals);
  expect(corrected.consumedApprovals).toEqual(before.consumedApprovals);
  expect(debited).toEqual(before);
  expect(applyContractEvent(corrected, event)).toEqual(corrected);
 } finally { await f.dispose(); }
});

it('requires a consumed exact-scope receipt for an approved void and permits only one void', async () => {
 const f = contractFixture();
 try {
  const ready = failureReadyIndex(f);
  const debited = applyContractEvent(ready.index, ready.event);
  const receipt = { id: 'correction-approval-a', requestId: 'correction-request-a', candidateDigest: 'a'.repeat(64), context: { kind: 'budget-correction' as const, chainId: f.chainId, obligationId: 'obligation-a', debitIds: [ready.entry.id] }, decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 5 };
  const approvalEvent = { type: 'contract/failure-correction-approved' as const, chainId: f.chainId, approval: receipt, debitIds: [ready.entry.id] };
  const approved = applyContractEvent(debited, approvalEvent);
  const voidEntry = { id: 'void-approved', chainId: f.chainId, obligationId: 'obligation-a', runId: ready.entry.runId, action: 'void' as const, debitId: ready.entry.id, assessmentId: ready.entry.assessmentId, basisRefs: ['correction-evidence'], correctionApprovalId: receipt.id };
  const event = { type: 'contract/failure-ledger-recorded' as const, chainId: f.chainId, entry: voidEntry };
  const corrected = applyContractEvent(approved, event);
  expect(corrected.failureLedger.get(ready.entry.id)).toEqual(ready.entry);
  expect(corrected.failureLedger.get(voidEntry.id)).toEqual(voidEntry);
  expect(corrected.consumedApprovals.has(receipt.id)).toBe(true);
  expect(corrected.consumedApprovals.get(receipt.id)).toBe(canonicalDigest(receipt));
  expect(applyContractEvent(corrected, event)).toEqual(corrected);
  expect(() => applyContractEvent(corrected, { ...event, entry: { ...voidEntry, id: 'second-void' } })).toThrow();

  for (const badReceipt of [
   { ...receipt, context: { ...receipt.context, chainId: 'wrong-chain' } },
   { ...receipt, context: { ...receipt.context, obligationId: 'wrong-obligation' } },
   { ...receipt, context: { ...receipt.context, debitIds: ['another-debit'] } },
  ]) {
   const invalid = structuredClone(debited);
   invalid.approvals.set(badReceipt.id, badReceipt);
   invalid.consumedApprovals.set(badReceipt.id, canonicalDigest(badReceipt));
   expect(() => applyContractEvent(invalid, event)).toThrow();
  }
  const unconsumed = structuredClone(debited);
  unconsumed.approvals.set(receipt.id, receipt);
  expect(() => applyContractEvent(unconsumed, event)).toThrow();
  expect(() => applyContractEvent(debited, event)).toThrow();
  expect(() => applyContractEvent(approved, { ...event, entry: { ...voidEntry, correctionApprovalId: 'unverified-string' } })).toThrow();
 } finally { await f.dispose(); }
});

it('keeps ledger event shape and index immutable when rejecting malformed voids', async () => {
 const f = contractFixture();
 try {
  const ready = failureReadyIndex(f);
  const debited = applyContractEvent(ready.index, ready.event);
  const voidEntry = { id: 'void-a', chainId: f.chainId, obligationId: 'obligation-a', runId: 'run-a', action: 'void' as const, debitId: ready.entry.id, assessmentId: ready.assessment.id, basisRefs: ['correction-evidence'], correctionApprovalId: null };
  const event = { type: 'contract/failure-ledger-recorded' as const, chainId: f.chainId, entry: voidEntry };
  const malformed = [
   { ...event, extra: true },
   { ...event, chainId: 'other-chain' },
   { ...event, entry: { ...voidEntry, obligationId: 'other-obligation' } },
   { ...event, entry: { ...voidEntry, action: 'debit' } },
   { ...event, entry: { ...voidEntry, debitId: 'missing-debit' } },
   { ...event, entry: { ...voidEntry, debitId: 'void-a' } },
   { ...event, entry: { ...voidEntry, basisRefs: [] } },
   { ...event, entry: { ...voidEntry, basisRefs: ['same', 'same'] } },
   { ...event, entry: { ...voidEntry, correctionApprovalId: '' } },
   { ...event, entry: { ...voidEntry, assessmentId: '' } },
   { ...event, entry: { ...voidEntry, runId: '' } },
  ];
  for (const invalid of malformed) {
   const before = structuredClone(debited);
   expect(() => applyContractEvent(debited, invalid as unknown as Parameters<typeof applyContractEvent>[1])).toThrow();
   expect(debited).toEqual(before);
  }
  const voided = applyContractEvent(debited, event);
  expect(voided.failureLedger.size).toBe(2);
  const afterFirstVoid = structuredClone(voided);
  const secondVoid = { ...event, entry: { ...voidEntry, id: 'void-b' } };
  expect(() => applyContractEvent(voided, secondVoid)).toThrow();
  expect(voided).toEqual(afterFirstVoid);
 } finally { await f.dispose(); }
});

it('projects technical recovery attempts by fault root and replays exact records idempotently', () => {
 const firstRecord = {
  rootId: 'fault-root-a', taskId: 'task-a', operation: 'execution' as const,
  attempt: 1, limit: 3, progressDigest: 'a'.repeat(64), state: 'pending' as const,
  basisRefs: ['failure-evidence-a'], lastErrorRef: null,
 };
 const firstEvent = { type: 'contract/technical-recovery-recorded' as const, chainId: 'chain-a', recovery: firstRecord };
 const empty = emptyContractIndex();
 const first = applyContractEvent(empty, firstEvent);

 expect(first.technicalRecoveries.size).toBe(1);
 expect(first.technicalRecoveries.get(firstRecord.rootId)).toEqual(firstRecord);
 expect(first.technicalRecoveries.has(firstRecord.taskId)).toBe(false);
 expect(empty.technicalRecoveries.size).toBe(0);
 expect(applyContractEvent(first, firstEvent)).toEqual(first);

 const retryRecord = {
  ...firstRecord, taskId: 'task-b', attempt: 2,
  basisRefs: ['failure-evidence-a', 'failure-evidence-b'], lastErrorRef: 'failure-evidence-b',
 };
 const retried = applyContractEvent(first, {
  type: 'contract/technical-recovery-recorded', chainId: 'chain-a', recovery: retryRecord,
 });
 expect(retried.technicalRecoveries.size).toBe(1);
 expect(retried.technicalRecoveries.get(firstRecord.rootId)).toEqual(retryRecord);
 expect(retried.technicalRecoveries.has(retryRecord.taskId)).toBe(false);

 const thirdAttempt = { ...retryRecord, attempt: 3, lastErrorRef: 'failure-evidence-c' };
 const atLimit = applyContractEvent(retried, {
  type: 'contract/technical-recovery-recorded', chainId: 'chain-a', recovery: thirdAttempt,
 });
 const finishedRecord = { ...thirdAttempt, state: 'exhausted' as const };
 const exhausted = applyContractEvent(atLimit, {
  type: 'contract/technical-recovery-recorded', chainId: 'chain-a', recovery: finishedRecord,
 });
 expect(exhausted.technicalRecoveries.get(firstRecord.rootId)).toEqual(finishedRecord);
 expect(() => applyContractEvent(exhausted, {
  type: 'contract/technical-recovery-recorded', chainId: 'chain-a', recovery: { ...finishedRecord, taskId: 'task-c' },
 })).toThrow();
});

it('allows a successor recovery process only after a terminal root record and changed progress digest', () => {
 const rootId = 'fault-root-b';
 const firstAttempt = {
  rootId, taskId: 'task-a', operation: 'publication' as const,
  attempt: 1, limit: 2, progressDigest: 'b'.repeat(64), state: 'pending' as const,
  basisRefs: ['error-ref-a'], lastErrorRef: null,
 };
 const event = { type: 'contract/technical-recovery-recorded' as const, chainId: 'chain-a', recovery: firstAttempt };
 let index = applyContractEvent(emptyContractIndex(), event);
 const secondAttempt = { ...firstAttempt, taskId: 'task-b', attempt: 2, lastErrorRef: 'error-ref-b' };
 index = applyContractEvent(index, { ...event, recovery: secondAttempt });
 const terminal = { ...secondAttempt, state: 'exhausted' as const };
 index = applyContractEvent(index, { ...event, recovery: terminal });

 expect(() => applyContractEvent(index, {
  ...event, recovery: { ...terminal, taskId: 'task-b', attempt: 1, state: 'pending' },
 })).toThrow();

 const progressed = {
  ...terminal, taskId: 'task-b', attempt: 1, progressDigest: 'c'.repeat(64), state: 'pending' as const,
  basisRefs: ['new-capability-evidence'],
 };
 const next = applyContractEvent(index, { ...event, recovery: progressed });
 expect(next.technicalRecoveries.size).toBe(1);
 expect(next.technicalRecoveries.get(rootId)).toEqual(progressed);
 expect(index.technicalRecoveries.get(rootId)).toEqual(terminal);

 const sameDigest = { ...progressed, taskId: 'task-c', attempt: 1 };
 expect(() => applyContractEvent(next, { ...event, recovery: sameDigest })).toThrow();
});

it('rejects malformed technical recovery records and changed-content same-attempt replays without mutation', () => {
 const record = {
  rootId: 'fault-root-c', taskId: 'task-a', operation: 'delegation' as const,
  attempt: 1, limit: 3, progressDigest: 'd'.repeat(64), state: 'pending' as const,
  basisRefs: ['machine-error-a'], lastErrorRef: null,
 };
 const event = { type: 'contract/technical-recovery-recorded' as const, chainId: 'chain-a', recovery: record };
 const malformed = [
  { ...record, operation: 'task-retry' },
  { ...record, operation: ['execution'] },
  { ...record, state: 'failed' },
  { ...record, rootId: '' },
  { ...record, taskId: '  ' },
  { ...record, attempt: 0 },
  { ...record, attempt: 1.5 },
  { ...record, attempt: Number.MAX_SAFE_INTEGER + 1 },
  { ...record, limit: 0 },
  { ...record, limit: Number.MAX_SAFE_INTEGER + 1 },
  { ...record, attempt: 4 },
  { ...record, progressDigest: 'D'.repeat(64) },
  { ...record, progressDigest: 'digest' },
  { ...record, basisRefs: [] },
  { ...record, basisRefs: ['same-ref', 'same-ref'] },
  { ...record, basisRefs: ['   '] },
  { ...record, basisRefs: ['bad\nref'] },
  { ...record, lastErrorRef: '' },
  { ...record, lastErrorRef: '  ' },
  { ...record, lastErrorRef: 'bad\u0000ref' },
  { ...record, extra: true },
 ];
 for (const recovery of malformed) {
  const before = emptyContractIndex();
  const snapshot = structuredClone(before);
  expect(() => applyContractEvent(before, { ...event, recovery } as unknown as Parameters<typeof applyContractEvent>[1])).toThrow();
  expect(before).toEqual(snapshot);
 }

 const malformedEvent = { ...event, extra: true } as unknown as Parameters<typeof applyContractEvent>[1];
 expect(() => applyContractEvent(emptyContractIndex(), malformedEvent)).toThrow();

 const first = applyContractEvent(emptyContractIndex(), event);
 const changedReplay = { ...event, recovery: { ...record, basisRefs: ['changed-evidence'] } };
 const snapshot = structuredClone(first);
 expect(() => applyContractEvent(first, changedReplay)).toThrow();
 expect(first).toEqual(snapshot);
});

it('requires pending attempts to settle and exhausts only at the configured limit', () => {
 const record = {
  rootId: 'fault-root-d', taskId: 'task-a', operation: 'review-engine' as const,
  attempt: 1, limit: 2, progressDigest: 'e'.repeat(64), state: 'pending' as const,
  basisRefs: ['engine-error-a'], lastErrorRef: null,
 };
 const event = { type: 'contract/technical-recovery-recorded' as const, chainId: 'chain-a', recovery: record };
 const pending = applyContractEvent(emptyContractIndex(), event);

 expect(() => applyContractEvent(pending, {
  ...event, recovery: { ...record, attempt: 2, lastErrorRef: null },
 })).toThrow();
 expect(() => applyContractEvent(pending, {
  ...event, recovery: { ...record, state: 'exhausted' },
 })).toThrow();

 const recovered = applyContractEvent(pending, {
  ...event, recovery: { ...record, state: 'recovered' },
 });
 expect(recovered.technicalRecoveries.get(record.rootId)?.state).toBe('recovered');
 expect(() => applyContractEvent(recovered, {
  ...event, recovery: { ...record, state: 'exhausted' },
 })).toThrow();
});

it('records current plan and delivery reviews immutably and idempotently', async () => {
 const f = contractFixture();
 try {
  const proposed = proposedPlanIndex(f, 'p-task');
  expect(proposed.active.get(f.chainId)?.planRef).toBeNull();
  const before = structuredClone(proposed);
  const planReview = {
   reviewTaskId: 'pt-review-a',
   target: { kind: 'plan' as const, taskId: 'p-task', policyRef: f.policy.ref, planRef: f.plan.ref },
   result: { path: 'objects/plan-review.json', sha256: 'c'.repeat(64), mediaType: 'application/json', complete: true },
   reasonKind: 'plan-failure' as const,
  };
  const planEvent = { type: 'contract/review-recorded' as const, chainId: f.chainId, review: planReview };
  expectReviewRejected(proposed, { ...planEvent, review: { ...planReview, target: { ...planReview.target, taskId: 'wrong-producer' } } });
  expectReviewRejected(proposed, { ...planEvent, review: { ...planReview, target: { ...planReview.target, policyRef: { ...f.policy.ref, digest: 'f'.repeat(64) } } } });
  expectReviewRejected(proposed, { ...planEvent, review: { ...planReview, target: { ...planReview.target, planRef: { ...f.plan.ref, id: 'other-plan' } } } });
  const afterPlanReview = applyContractEvent(proposed, planEvent);
  expect(afterPlanReview.reviews.get(planReview.reviewTaskId)).toEqual(planReview);
  expect(proposed).toEqual(before);
  expect(applyContractEvent(afterPlanReview, planEvent)).toEqual(afterPlanReview);
  const changedReplay = { ...planEvent, review: { ...planReview, reasonKind: 'accepted' as const } };
  expectReviewRejected(afterPlanReview, changedReplay);

  const adoption = {
   type: 'contract/plan-adopted' as const,
   chainId: f.chainId,
   planRef: f.plan.ref,
   expectedPolicyRef: f.policy.ref,
   expectedPlanRef: null,
   basisRefs: ['pt-review-a'],
   budgetSnapshot: { 'obligation-a': 3 },
   obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved-obligation'] }],
  };
  const adopted = applyContractEvent(afterPlanReview, adoption);
  expect(adopted.active.get(f.chainId)?.planRef).toEqual(f.plan.ref);

  const deliveryReview = {
   reviewTaskId: 'dt-review-a',
   target: { kind: 'delivery' as const, taskId: 'dt-task', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: 'd'.repeat(40) },
   result: { path: 'objects/delivery-review.json', sha256: 'e'.repeat(64), mediaType: 'application/json', complete: true },
   reasonKind: 'implementation-failure' as const,
  };
  const deliveryEvent = { type: 'contract/review-recorded' as const, chainId: f.chainId, review: deliveryReview };
  const afterDeliveryReview = applyContractEvent(adopted, deliveryEvent);
  expect(afterDeliveryReview.reviews.get(deliveryReview.reviewTaskId)).toEqual(deliveryReview);
  expect(adopted.reviews.has(deliveryReview.reviewTaskId)).toBe(false);
  expect(applyContractEvent(afterDeliveryReview, deliveryEvent)).toEqual(afterDeliveryReview);
 } finally { await f.dispose(); }
});

it('allows PT to review a proposed plan revision while the old plan remains active', async () => {
 const f = contractFixture();
 try {
  const index = structuredClone(f.index);
  index.policies.set(`${f.policy.ref.id}:${f.policy.ref.revision}`, f.policy);
  index.plans.set(`${f.plan.ref.id}:${f.plan.ref.revision}`, f.plan);
  const body = {
   ...f.plan.body,
   items: f.plan.body.items.map(item => ({ ...item, expectedAssertions: [...item.expectedAssertions, 'Retains the old contract'] })),
  };
  const candidate = {
   ...f.plan,
   ref: { ...f.plan.ref, revision: f.plan.ref.revision + 1, digest: canonicalDigest(body) },
   body,
   previous: f.plan.ref,
   sourceRefs: ['analysis-revision-b'],
  };
  const proposal = applyContractEvent(index, {
   type: 'contract/plan-proposed', chainId: f.chainId, plan: candidate, producerTaskId: 'p-task-revised',
  });
  expect(proposal.active.get(f.chainId)?.planRef).toEqual(f.plan.ref);

  const review = {
   reviewTaskId: 'pt-review-revision',
   target: { kind: 'plan' as const, taskId: 'p-task-revised', policyRef: f.policy.ref, planRef: candidate.ref },
   result: { path: 'objects/revised-plan-review.json', sha256: 'b'.repeat(64), mediaType: 'application/json', complete: true },
   reasonKind: 'plan-failure' as const,
  };
  const event = { type: 'contract/review-recorded' as const, chainId: f.chainId, review };
  const before = structuredClone(proposal);
  const reviewed = applyContractEvent(proposal, event);
  expect(reviewed.reviews.get(review.reviewTaskId)).toEqual(review);
  expect(proposal).toEqual(before);
  expect(reviewed.active.get(f.chainId)?.planRef).toEqual(f.plan.ref);
 } finally { await f.dispose(); }
});

it('reviews an approved amendment-policy plan candidate before activation', async () => {
 const f = contractFixture();
 try {
  const producerTaskId = 'd-amendment-task';
  const { index, policy, plan, approval } = proposedAmendmentPlanIndex(f, producerTaskId);
  const activeBefore = structuredClone(index.active.get(f.chainId));
  const before = structuredClone(index);
  expect(index.consumedApprovals.has(approval.id)).toBe(false);
  expect(activeBefore).toEqual({ policyRef: f.policy.ref, planRef: f.plan.ref });

  const review = {
   reviewTaskId: 'pt-review-amendment',
   target: { kind: 'plan' as const, taskId: producerTaskId, policyRef: policy.ref, planRef: plan.ref },
   result: { path: 'objects/amendment-plan-review.json', sha256: 'f'.repeat(64), mediaType: 'application/json', complete: true },
   reasonKind: 'plan-failure' as const,
  };
  const event = { type: 'contract/review-recorded' as const, chainId: f.chainId, review };
  expectReviewRejected(index, { ...event, review: { ...review, target: { ...review.target, policyRef: f.policy.ref } } });
  expectReviewRejected(index, { ...event, chainId: 'other-chain' });
  expectReviewRejected(index, { ...event, review: { ...review, target: { ...review.target, taskId: 'wrong-producer' } } });

  const reviewed = applyContractEvent(index, event);
  expect(reviewed.reviews.get(review.reviewTaskId)).toEqual(review);
  expect(index).toEqual(before);
  expect(reviewed.active.get(f.chainId)).toEqual(activeBefore);
  expect(reviewed.consumedApprovals.has(approval.id)).toBe(false);
  expect(applyContractEvent(reviewed, event)).toEqual(reviewed);
 } finally { await f.dispose(); }
});

it('binds a same-policy D plan review to its exact consumed revision approval', async () => {
 const f = contractFixture();
 try {
  const producerTaskId = 'd-same-policy-task';
  const { index, withAlternate, plan, alternatePlan, approval } = approvedSamePolicyPlanIndex(f, producerTaskId);
  const review = {
   reviewTaskId: 'pt-review-same-policy',
   target: { kind: 'plan' as const, taskId: producerTaskId, policyRef: f.policy.ref, planRef: plan.ref },
   result: { path: 'objects/same-policy-review.json', sha256: 'e'.repeat(64), mediaType: 'application/json', complete: true },
   reasonKind: 'plan-failure' as const,
  };
  const event = { type: 'contract/review-recorded' as const, chainId: f.chainId, review };
  const before = structuredClone(index);
  expect(index.consumedApprovals.has(approval.id)).toBe(true);
  const reviewed = applyContractEvent(index, event);
  expect(reviewed.reviews.get(review.reviewTaskId)).toEqual(review);
  expect(reviewed.active.get(f.chainId)).toEqual({ policyRef: f.policy.ref, planRef: f.plan.ref });
  expect(index).toEqual(before);

  expectReviewRejected(withAlternate, {
   ...event,
   review: { ...review, reviewTaskId: 'pt-review-wrong-approved-plan', target: { ...review.target, planRef: alternatePlan.ref } },
  });
 } finally { await f.dispose(); }
});

it('rejects an unconsumed amendment plan whose predecessor differs from the revision request', async () => {
 const f = contractFixture();
 try {
  const producerTaskId = 'd-amendment-task';
  const { index, policy, plan } = proposedAmendmentPlanIndex(f, producerTaskId, true);
  expect(plan.previous).not.toEqual(f.plan.ref);
  const review = {
   reviewTaskId: 'pt-review-wrong-amendment-predecessor',
   target: { kind: 'plan' as const, taskId: producerTaskId, policyRef: policy.ref, planRef: plan.ref },
   result: { path: 'objects/wrong-amendment-predecessor-review.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true },
   reasonKind: 'plan-failure' as const,
  };
  expectReviewRejected(index, { type: 'contract/review-recorded', chainId: f.chainId, review });
 } finally { await f.dispose(); }
});

it('keeps an ordinary P plan review valid alongside another task revision request', async () => {
 const f = contractFixture();
 try {
  const { index } = proposedAmendmentPlanIndex(f, 'd-unrelated-revision-task');
  const plan = {
   ...f.plan,
   ref: { ...f.plan.ref, id: 'p-independent-plan' },
   previous: null,
   sourceRefs: ['p-independent-analysis'],
  };
  const proposed = applyContractEvent(index, {
   type: 'contract/plan-proposed', chainId: f.chainId, plan, producerTaskId: 'p-independent-task',
  });
  const review = {
   reviewTaskId: 'pt-review-independent-p-plan',
   target: { kind: 'plan' as const, taskId: 'p-independent-task', policyRef: f.policy.ref, planRef: plan.ref },
   result: { path: 'objects/independent-p-review.json', sha256: 'b'.repeat(64), mediaType: 'application/json', complete: true },
   reasonKind: 'plan-failure' as const,
  };
  const before = structuredClone(proposed);
  const reviewed = applyContractEvent(proposed, { type: 'contract/review-recorded', chainId: f.chainId, review });
  expect(reviewed.reviews.get(review.reviewTaskId)).toEqual(review);
  expect(proposed).toEqual(before);
 } finally { await f.dispose(); }
});

it('rejects malformed review shapes, refs, and reason kinds without mutation', async () => {
 const f = contractFixture();
 try {
  const proposed = proposedPlanIndex(f, 'p-task');
  const review = {
   reviewTaskId: 'review-malformed',
   target: { kind: 'plan' as const, taskId: 'p-task', policyRef: f.policy.ref, planRef: f.plan.ref },
   result: { path: 'objects/review.json', sha256: 'f'.repeat(64), mediaType: 'application/json', complete: true },
   reasonKind: 'plan-failure' as const,
  };
  const event = { type: 'contract/review-recorded' as const, chainId: f.chainId, review };
  expectReviewRejected(f.index, event);
  const malformed: unknown[] = [
   { ...event, extra: true },
   { ...event, chainId: '' },
   { ...event, review: { ...review, extra: true } },
   { ...event, review: { ...review, reviewTaskId: '  ' } },
   { ...event, review: { ...review, reasonKind: 'unrecognized' } },
   { ...event, review: { ...review, target: { ...review.target, kind: 'other' } } },
   { ...event, review: { ...review, target: { ...review.target, codeDigest: 'a'.repeat(64) } } },
   { ...event, review: { ...review, target: { ...review.target, taskId: '' } } },
   { ...event, review: { ...review, target: { ...review.target, policyRef: { ...review.target.policyRef, extra: true } } } },
   { ...event, review: { ...review, target: { ...review.target, planRef: { ...review.target.planRef, digest: 'bad' } } } },
   { ...event, review: { ...review, target: { kind: 'delivery', taskId: 'dt-task', policyRef: f.policy.ref, planRef: f.plan.ref } } },
   { ...event, review: { ...review, target: { kind: 'delivery', taskId: 'dt-task', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: 'bad' } } },
   { ...event, review: { ...review, result: { ...review.result, extra: true } } },
   { ...event, review: { ...review, result: { ...review.result, path: '' } } },
   { ...event, review: { ...review, result: { ...review.result, sha256: 'bad' } } },
   { ...event, review: { ...review, result: { ...review.result, complete: 'true' } } },
  ];
  for (const malformedEvent of malformed) expectReviewRejected(proposed, malformedEvent);
 } finally { await f.dispose(); }
});

it('binds reviews to the event chain active refs and rejects cross-chain task-id conflicts', async () => {
 const f = contractFixture();
 const other = contractFixture();
 try {
  const review = {
   reviewTaskId: 'global-review-task',
   target: { kind: 'plan' as const, taskId: 'p-task-a', policyRef: f.policy.ref, planRef: f.plan.ref },
   result: { path: 'objects/global-review.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true },
   reasonKind: 'plan-failure' as const,
  };
  const firstProposal = proposedPlanIndex(f, 'p-task-a');
  const firstEvent = { type: 'contract/review-recorded' as const, chainId: f.chainId, review };
  const first = applyContractEvent(firstProposal, firstEvent);

  const otherPolicy = { ...other.policy, ref: { ...other.policy.ref, id: 'policy-b' }, sourceRefs: ['approval-b'] };
  const otherPlanBody = { ...other.plan.body, policyRef: otherPolicy.ref };
  const otherPlan = { ...other.plan, ref: { ...other.plan.ref, id: 'plan-b', digest: canonicalDigest(otherPlanBody) }, body: otherPlanBody };
  const otherApproval = { ...other.index.approvals.get('approval-a')!, id: 'approval-b', requestId: 'approval-request-b' };
  const crossChain = structuredClone(first);
  crossChain.policies.set('policy-b:1', otherPolicy);
  crossChain.plans.set('plan-b:1', otherPlan);
  crossChain.approvals.set(otherApproval.id, otherApproval);
  crossChain.consumedApprovals.set(otherApproval.id, canonicalDigest(otherApproval));
  crossChain.active.set('chain-b', { policyRef: otherPolicy.ref, planRef: null });
  crossChain.planProposals.set('plan-b:1', {
   type: 'contract/plan-proposed', chainId: 'chain-b', plan: otherPlan, producerTaskId: 'p-task-b',
  });

  expect(resolveContract(crossChain, 'chain-b').ok).toBe(true);
  expectReviewRejected(crossChain, { ...firstEvent, chainId: 'chain-b' });
  const conflictingChainEvent = {
   ...firstEvent,
   chainId: 'chain-b',
   review: {
    ...review,
    target: { ...review.target, taskId: 'p-task-b', policyRef: otherPolicy.ref, planRef: otherPlan.ref },
   },
  };
  expectReviewRejected(crossChain, conflictingChainEvent);
 } finally { await Promise.all([f.dispose(), other.dispose()]); }
});

it('creates publication requests and replays exact request ids idempotently', () => {
 const index = emptyContractIndex();
 const publication = publicationRecord();
 const event = { type: 'contract/publication-checkpoint' as const, chainId: 'chain-a', publication };
 const before = structuredClone(index);
 const requested = applyContractEvent(index, event);
 expect(requested.pendingPublications.get(publication.requestId)).toEqual(publication);
 expect(index).toEqual(before);
 expect(applyContractEvent(requested, event)).toEqual(requested);

 expectPublicationRejected(requested, {
  ...event,
  publication: { ...publication, pagePath: 'space/pages/other-page' },
 });
});

it('records requested to written to verified with complete readback evidence', () => {
 const publication = publicationRecord();
 const requested = applyContractEvent(emptyContractIndex(), {
  type: 'contract/publication-checkpoint', chainId: 'chain-a', publication,
 });
 const writtenRecord = { ...publication, step: 'written' as const, result: publicationArtifact() };
 const writtenEvent = { type: 'contract/publication-checkpoint' as const, chainId: 'chain-a', publication: writtenRecord };
 const writtenBefore = structuredClone(requested);
 const written = applyContractEvent(requested, writtenEvent);
 expect(written.pendingPublications.get(publication.requestId)).toEqual(writtenRecord);
 expect(requested).toEqual(writtenBefore);
 expect(applyContractEvent(written, writtenEvent)).toEqual(written);

 const verifiedRecord = {
  ...writtenRecord,
  step: 'verified' as const,
  result: publicationArtifact({ path: 'objects/publication-readback.json', sha256: 'd'.repeat(64) }),
 };
 const verifiedEvent = { type: 'contract/publication-checkpoint' as const, chainId: 'chain-a', publication: verifiedRecord };
 const verifiedBefore = structuredClone(written);
 const verified = applyContractEvent(written, verifiedEvent);
 expect(verified.pendingPublications.get(publication.requestId)).toEqual(verifiedRecord);
 expect(written).toEqual(verifiedBefore);
 expect(applyContractEvent(verified, verifiedEvent)).toEqual(verified);
 expectPublicationRejected(verified, {
  ...verifiedEvent,
  publication: { ...verifiedRecord, step: 'uncertain', result: publicationArtifact({ complete: false }) },
 });
});

it('records uncertainty after a request or write without retrying the page creation', () => {
 const publication = publicationRecord();
 const requestEvent = { type: 'contract/publication-checkpoint' as const, chainId: 'chain-a', publication };
 const requested = applyContractEvent(emptyContractIndex(), requestEvent);
 const uncertainRecord = { ...publication, step: 'uncertain' as const, result: null };
 const uncertainEvent = { ...requestEvent, publication: uncertainRecord };
 const uncertain = applyContractEvent(requested, uncertainEvent);
 expect(uncertain.pendingPublications.get(publication.requestId)).toEqual(uncertainRecord);
 expect(applyContractEvent(uncertain, uncertainEvent)).toEqual(uncertain);
 expectPublicationRejected(uncertain, {
  ...requestEvent,
  publication: { ...publication, step: 'written', result: publicationArtifact() },
 });

 const writtenRecord = { ...publication, step: 'written' as const, result: publicationArtifact() };
 const written = applyContractEvent(requested, { ...requestEvent, publication: writtenRecord });
 const uncertainAfterWrite = {
  ...writtenRecord,
  step: 'uncertain' as const,
  result: publicationArtifact({ path: 'objects/readback-error.json', sha256: 'e'.repeat(64), complete: false }),
 };
 const uncertainAfterWriteEvent = { ...requestEvent, publication: uncertainAfterWrite };
 const uncertainWritten = applyContractEvent(written, uncertainAfterWriteEvent);
 expect(uncertainWritten.pendingPublications.get(publication.requestId)).toEqual(uncertainAfterWrite);
 expectPublicationRejected(uncertainWritten, {
  ...requestEvent,
  publication: writtenRecord,
 });
});

it('resolves an uncertain page by verifying the same target without writing it again', () => {
 const publication = publicationRecord();
 const requestedEvent = { type: 'contract/publication-checkpoint' as const, chainId: 'chain-a', publication };
 const requested = applyContractEvent(emptyContractIndex(), requestedEvent);
 const writtenRecord = { ...publication, step: 'written' as const, result: publicationArtifact() };
 const written = applyContractEvent(requested, { ...requestedEvent, publication: writtenRecord });
 const uncertainRecord = {
  ...writtenRecord,
  step: 'uncertain' as const,
  result: publicationArtifact({ path: 'objects/readback-error.json', sha256: 'e'.repeat(64), complete: false }),
 };
 const uncertain = applyContractEvent(written, { ...requestedEvent, publication: uncertainRecord });
 const verifiedRecord = {
  ...uncertainRecord,
  step: 'verified' as const,
  result: publicationArtifact({ path: 'objects/original-page-readback.json', sha256: 'f'.repeat(64), complete: true }),
 };
 const verifiedEvent = { ...requestedEvent, publication: verifiedRecord };
 const before = structuredClone(uncertain);
 const verified = applyContractEvent(uncertain, verifiedEvent);
 expect(verified.pendingPublications.get(publication.requestId)).toEqual(verifiedRecord);
 expect(uncertain).toEqual(before);
 expect(applyContractEvent(verified, verifiedEvent)).toEqual(verified);
 expectPublicationRejected(uncertain, {
  ...verifiedEvent,
  publication: { ...verifiedRecord, pagePath: 'space/pages/another-page' },
 });
});

it('rejects invalid publication transitions, identity drift, and malformed artifacts without mutation', () => {
 const publication = publicationRecord();
 const requested = emptyContractIndex();
 requested.pendingPublications.set(publication.requestId, structuredClone(publication));
 const requestedEvent = { type: 'contract/publication-checkpoint' as const, chainId: 'chain-a', publication };
 const written = { ...publication, step: 'written' as const, result: publicationArtifact() };
 const writtenEvent = { ...requestedEvent, publication: written };
 const malformed: unknown[] = [
  { ...requestedEvent, chainId: '' },
  { ...requestedEvent, extra: true },
  { ...requestedEvent, publication: { ...publication, extra: true } },
  { ...requestedEvent, publication: { ...publication, requestId: '' } },
  { ...requestedEvent, publication: { ...publication, taskId: '' } },
  { ...requestedEvent, publication: { ...publication, phase: 'other' } },
  { ...requestedEvent, publication: { ...publication, pagePath: '' } },
  { ...requestedEvent, publication: { ...publication, contentDigest: 'bad' } },
  { ...requestedEvent, publication: { ...publication, sourceRefs: [] } },
  { ...requestedEvent, publication: { ...publication, sourceRefs: [{ ...publication.sourceRefs[0]!, digest: 'bad' }] } },
  { ...requestedEvent, publication: { ...publication, sourceRefs: [{ ...publication.sourceRefs[0]!, id: '' }] } },
  { ...requestedEvent, publication: { ...publication, sourceRefs: [{ ...publication.sourceRefs[0]!, revision: 0 }] } },
  { ...requestedEvent, publication: { ...publication, sourceRefs: [{ ...publication.sourceRefs[0]!, extra: true }] } },
  { ...requestedEvent, publication: { ...publication, sourceRefs: [publication.sourceRefs[0], publication.sourceRefs[0]] } },
  { ...requestedEvent, publication: { ...publication, sourceRefs: [publication.sourceRefs[0]!, { ...publication.sourceRefs[0]!, digest: 'f'.repeat(64) }] } },
  { ...requestedEvent, publication: { ...publication, result: publicationArtifact() } },
  { ...requestedEvent, publication: { ...publication, step: 'uncertain' } },
  { ...requestedEvent, publication: { ...publication, step: 'written', result: null } },
  { ...requestedEvent, publication: { ...publication, step: 'verified', result: publicationArtifact() } },
  { ...requestedEvent, publication: { ...publication, step: 'written', result: { ...publicationArtifact(), extra: true } } },
  { ...requestedEvent, publication: { ...publication, step: 'written', result: { ...publicationArtifact(), path: '' } } },
  { ...requestedEvent, publication: { ...publication, step: 'written', result: { ...publicationArtifact(), sha256: 'bad' } } },
  { ...requestedEvent, publication: { ...publication, step: 'written', result: { path: 'objects/result.json', mediaType: 'application/json', complete: true } } },
  { ...requestedEvent, publication: { ...publication, step: 'written', result: { ...publicationArtifact(), mediaType: '' } } },
  { ...requestedEvent, publication: { ...publication, step: 'written', result: { ...publicationArtifact(), complete: 'true' } } },
  { ...writtenEvent, publication: { ...written, requestId: 'other-request' } },
 ];
 for (const event of malformed) expectPublicationRejected(emptyContractIndex(), event);

 const changedIdentity: Partial<PendingPublicationRecord>[] = [
  { taskId: 'other-task' },
  { phase: 'w3' },
  { pagePath: 'space/pages/other-page' },
  { sourceRefs: [{ id: 'delivery-b', revision: 1, digest: 'f'.repeat(64) }] },
  { contentDigest: 'f'.repeat(64) },
 ];
 for (const changed of changedIdentity) {
  expectPublicationRejected(requested, {
   ...writtenEvent,
   publication: { ...written, ...changed },
  });
 }

 const writtenIndex = emptyContractIndex();
 writtenIndex.pendingPublications.set(written.requestId, structuredClone(written));
 const invalidAfterWrite: unknown[] = [
  { ...writtenEvent, publication: { ...written, step: 'requested', result: null } },
  { ...writtenEvent, publication: { ...written, step: 'verified', result: null } },
  { ...writtenEvent, publication: { ...written, step: 'verified', result: publicationArtifact({ complete: false }) } },
 ];
 for (const event of invalidAfterWrite) expectPublicationRejected(writtenIndex, event);
});

it('records only a uniquely matching verified publication checkpoint', () => {
 const { index, chainId, publication } = verifiedPublicationHistory();
 const event = { type: 'contract/publication-recorded' as const, chainId, publication };
 const before = structuredClone(index);
 const recorded = applyContractEvent(index, event);
 expect(recorded.publications.get(publication.taskId)).toEqual(publication);
 expect(index).toEqual(before);
 expect(applyContractEvent(recorded, event)).toEqual(recorded);

 const changedCheckpoint = publicationRecord({
  requestId: 'publication-request-conflict', contentDigest: 'e'.repeat(64),
 });
 const conflictingHistory = addVerifiedPublicationHistory(recorded, chainId, changedCheckpoint);
 expectPublicationRejected(conflictingHistory.index, {
  ...event,
  publication: conflictingHistory.publication,
 });
});

it('rejects publication records without an exact verified checkpoint', () => {
 const { index, chainId, publication, writtenRecord } = verifiedPublicationHistory();
 const event = { type: 'contract/publication-recorded' as const, chainId, publication };
 expectPublicationRejected(emptyContractIndex(), event);

 const mismatches: Partial<PublicationRecord>[] = [
  { phase: 'w3' },
  { sourceRefs: [{ id: 'other-delivery', revision: 1, digest: 'f'.repeat(64) }] },
  { pagePath: 'space/pages/other-page' },
  { contentDigest: 'f'.repeat(64) },
  { result: publicationArtifact({ sha256: 'f'.repeat(64) }) },
  { result: publicationArtifact({ complete: false }) },
 ];
 for (const mismatch of mismatches) {
  expectPublicationRejected(index, {
   ...event,
   publication: { ...publication, ...mismatch },
  });
 }

 const writtenOnly = emptyContractIndex();
 const requestedRecord = publicationRecord();
 const requested = applyContractEvent(writtenOnly, {
  type: 'contract/publication-checkpoint', chainId, publication: requestedRecord,
 });
 const unverifiedIndex = applyContractEvent(requested, {
  type: 'contract/publication-checkpoint', chainId, publication: writtenRecord,
 });
 expectPublicationRejected(unverifiedIndex, {
  ...event,
  publication: { ...publication, result: writtenRecord.result! },
 });
});

it('rejects malformed publication records and multiple identical verified checkpoints', () => {
 const { index, chainId, publication, requestedRecord } = verifiedPublicationHistory();
 const event = { type: 'contract/publication-recorded' as const, chainId, publication };
 const malformed: unknown[] = [
  { ...event, chainId: '' },
  { ...event, extra: true },
  { ...event, publication: { ...publication, extra: true } },
  { ...event, publication: { ...publication, taskId: '' } },
  { ...event, publication: { ...publication, phase: 'other' } },
  { ...event, publication: { ...publication, pagePath: '' } },
  { ...event, publication: { ...publication, contentDigest: 'bad' } },
  { ...event, publication: { ...publication, sourceRefs: [] } },
  { ...event, publication: { ...publication, result: { ...publication.result, sha256: 'bad' } } },
  { ...event, publication: { ...publication, result: { ...publication.result, complete: false } } },
 ];
 for (const malformedEvent of malformed) expectPublicationRejected(index, malformedEvent);

 const duplicateRequest = { ...requestedRecord, requestId: 'publication-request-b' };
 const ambiguous = addVerifiedPublicationHistory(index, chainId, duplicateRequest);
 const before = structuredClone(ambiguous.index);
 expectPublicationRejected(ambiguous.index, event);
 expect(ambiguous.index).toEqual(before);
});
