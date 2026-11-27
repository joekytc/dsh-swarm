import type { ArtifactRef, PlanBody, PolicyBody, Ref, Versioned } from '../domain/execution-contract.js';
import type { SpecCard } from '../domain/types.js';
import type { ContentEntry, RoleContractView } from '../domain/role-contract.js';

export type VContextCurrentRecord<T> = Pick<Versioned<T>, 'ref' | 'body' | 'sourceRefs'>;

export type VContextPlanProjection =
  | { kind: 'adopted' | 'proposal'; record: VContextCurrentRecord<PlanBody> }
  | { kind: 'not-required'; reason: 'p-first-plan' | 'blocked-p-only' };

export interface VContextPublicationProjection {
  pagePathTemplate: string | null;
  pagePath: string | null;
  step: string;
  checkpoint: string;
  checkpointEventRef: string | null;
  sourceRefs: readonly Ref[];
  receipt: ArtifactRef | null;
  acceptedReview: null | {
    reviewTaskId: string;
    targetTaskId: string;
    eventRef: string;
    policyRef: Ref;
    planRef: Ref;
    codeDigest: string;
  };
}

export interface VContextProjectionInput {
  base: Omit<RoleContractView, 'task' | 'basis' | 'references'>;
  task: readonly ContentEntry[];
  references: readonly string[];
  specCard: Pick<SpecCard, 'id' | 'status' | 'sections' | 'attachments'>;
  policy: VContextCurrentRecord<PolicyBody>;
  plan: VContextPlanProjection;
  publication?: VContextPublicationProjection;
}

function scalar(value: string | number | boolean | null | undefined): string {
  if (value === undefined) return 'unknown';
  if (value === null) return 'null';
  if (typeof value === 'string') return value.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  return String(value);
}

function refText(ref: Ref): string {
  return ref.id + '@' + ref.revision + ':' + ref.digest;
}

function fields(prefix: string, values: readonly (readonly [string, string | number | boolean | null | undefined])[]): string[] {
  return values.map(([key, value]) => prefix + key + '=' + scalar(value));
}

function list(prefix: string, key: string, values: readonly string[]): string[] {
  if (values.length === 0) return [prefix + key + '=[]'];
  return values.map((value, index) => prefix + key + '[' + index + ']=' + scalar(value));
}

function refFields(prefix: string, key: string, ref: Ref): string[] {
  return fields(prefix, [
    [key + '.id', ref.id],
    [key + '.revision', ref.revision],
    [key + '.digest', ref.digest],
  ]);
}

function specEntry(spec: VContextProjectionInput['specCard']): ContentEntry {
  const lines = fields('spec.', [
    ['id', spec.id], ['specCard', spec.id], ['status', spec.status],
    ['problem', spec.sections.problem], ['solution', spec.sections.solution],
    ['testing', spec.sections.testing], ['out_of_scope', spec.sections.out_of_scope],
  ]);
  lines.push(...list('spec.', 'user_stories', spec.sections.user_stories));
  lines.push(...list('spec.', 'impl_decisions', spec.sections.impl_decisions));
  if (spec.attachments.length === 0) lines.push('spec.attachments=[]');
  else spec.attachments.forEach((attachment, index) => {
    lines.push(...fields('spec.', [
      ['attachments[' + index + '].kind', attachment.kind],
      ['attachments[' + index + '].ref', attachment.ref],
    ]));
  });
  return {
    id: 'spec-state',
    text: lines.join('\n'),
    sourceRefs: ['spec:' + spec.id, ...spec.attachments.map(item => item.ref)],
    producer: 'user',
    status: spec.status === 'approved' ? 'current' : 'unknown',
  };
}

function policyEntry(policy: VContextCurrentRecord<PolicyBody>): ContentEntry {
  const body = policy.body;
  const lines = fields('policy.', [
    ['ref', refText(policy.ref)], ['active policy ref', refText(policy.ref)],
    ['repo.repoDir', body.repo.repoDir],
    ['repo.commonGitDir', body.repo.commonGitDir],
    ['repo.baselineSha', body.repo.baselineSha],
    ['repo.targetBranch', body.repo.targetBranch],
    ['strictRedAudit', body.strictRedAudit],
    ['featurePushRequired', body.featurePushRequired],
  ]);
  lines.push(...refFields('policy.', 'ref', policy.ref));
  if (body.targets.length === 0) lines.push('policy.targets=[]');
  else body.targets.forEach((target, index) => lines.push(...fields('policy.', [
    ['targets[' + index + '].id', target.id],
    ['targets[' + index + '].text', target.text],
    ['targets[' + index + '].mandatory', target.mandatory],
  ])));
  lines.push(...list('policy.', 'runnerConstraints', body.runnerConstraints));
  lines.push(...(body.runnerConstraintKinds
    ? list('policy.', 'runnerConstraintKinds', body.runnerConstraintKinds)
    : ['policy.runnerConstraintKinds=not-declared']));
  if (body.dependencyGrants.length === 0) lines.push('policy.dependencyGrants=[]');
  else body.dependencyGrants.forEach((grant, index) => lines.push(...fields('policy.', [
    ['dependencyGrants[' + index + '].name', grant.name],
    ['dependencyGrants[' + index + '].requestedRange', grant.requestedRange],
    ['dependencyGrants[' + index + '].scope', grant.scope],
    ['dependencyGrants[' + index + '].installDir', grant.installDir],
  ])));
  lines.push(...list('policy.', 'environmentEffects', body.environmentEffects));
  if (body.verificationRequirements.length === 0) lines.push('policy.verificationRequirements=[]');
  else body.verificationRequirements.forEach((requirement, index) => lines.push(...fields('policy.', [
    ['verificationRequirements[' + index + '].targetId', requirement.targetId],
    ['verificationRequirements[' + index + '].layer', requirement.layer],
    ['verificationRequirements[' + index + '].method', requirement.method],
    ['verificationRequirements[' + index + '].gapId', requirement.gapId],
  ])));
  lines.push(...list('policy.', 'exactFiles', body.exactFiles));
  if (body.gaps.length === 0) lines.push('policy.gaps=[]');
  else body.gaps.forEach((gap, index) => {
    lines.push(...fields('policy.', [
      ['gaps[' + index + '].id', gap.id],
      ['gaps[' + index + '].reason', gap.reason],
      ['gaps[' + index + '].remainingRisk', gap.remainingRisk],
    ]));
    lines.push(...list('policy.', 'gaps[' + index + '].targetIds', gap.targetIds));
    lines.push(...list('policy.', 'gaps[' + index + '].alternatives', gap.alternatives));
    lines.push(...list('policy.', 'gaps[' + index + '].environment', gap.environment));
  });
  lines.push(...list('policy.', 'sourceRefs', policy.sourceRefs));
  return {
    id: 'policy:' + policy.ref.id,
    text: lines.join('\n'),
    sourceRefs: ['policy:' + refText(policy.ref), ...policy.sourceRefs],
    producer: 'user',
    status: 'current',
  };
}

function planEntry(plan: VContextPlanProjection): ContentEntry {
  if (plan.kind === 'not-required') {
    return {
      id: 'plan:not-adopted',
      text: [
        'plan.disposition=not-required',
        'plan.reason=' + plan.reason,
        'plan.ref=unknown',
        'plan.policyRef=unknown',
        'plan.sourceRefs=[]',
      ].join('\n'),
      sourceRefs: [], producer: 'system', status: 'unknown',
    };
  }
  const current = plan.record;
  const body = current.body;
  const prefix = 'plan.';
  const lines = fields(prefix, [
    ['disposition', plan.kind],
    [plan.kind === 'adopted' ? 'active adopted plan ref' : 'current unadopted P proposal ref', refText(current.ref)],
    ['ref', refText(current.ref)],
    ['policyRef', refText(body.policyRef)],
  ]);
  lines.push(...refFields(prefix, 'ref', current.ref), ...refFields(prefix, 'policyRef', body.policyRef));
  lines.push(...list(prefix, 'sourceRefs', current.sourceRefs));
  if (body.items.length === 0) lines.push('plan.items=[]');
  else body.items.forEach((item, index) => {
    const itemKey = 'items[' + index + ']';
    lines.push(...fields(prefix, [
      [itemKey + '.id', item.id],
      [itemKey + '.method', item.method],
      [itemKey + '.layer', item.layer],
      [itemKey + '.runner', item.runner],
      [itemKey + '.cwd', item.cwd],
      [itemKey + '.gapId', item.gapId],
      [itemKey + '.selection.kind', item.selection.kind],
    ]));
    lines.push('plan.' + itemKey + '.argv=' + JSON.stringify(item.argv));
    lines.push(...list(prefix, itemKey + '.obligationIds', item.obligationIds));
    lines.push(...list(prefix, itemKey + '.targetIds', item.targetIds));
    lines.push(...list(prefix, itemKey + '.sourceRefs', item.sourceRefs));
    lines.push(...list(prefix, itemKey + '.selection.values', item.selection.values));
    lines.push(...list(prefix, itemKey + '.expectedAssertions', item.expectedAssertions));
    lines.push(...list(prefix, itemKey + '.evidenceRequirements', item.evidenceRequirements));
  });
  if (body.constraintEvidence.length === 0) lines.push('plan.constraintEvidence=[]');
  else body.constraintEvidence.forEach((evidence, index) => {
    lines.push(...fields(prefix, [
      ['constraintEvidence[' + index + '].constraintIndex', evidence.constraintIndex],
      ['constraintEvidence[' + index + '].explanation', evidence.explanation],
    ]));
    lines.push(...list(prefix, 'constraintEvidence[' + index + '].sourceRefs', evidence.sourceRefs));
  });
  if (body.artifactRefs.length === 0) lines.push('plan.artifactRefs=[]');
  else body.artifactRefs.forEach((artifact, index) => lines.push(...fields(prefix, [
    ['artifactRefs[' + index + '].path', artifact.path],
    ['artifactRefs[' + index + '].sha256', artifact.sha256],
    ['artifactRefs[' + index + '].mediaType', artifact.mediaType],
    ['artifactRefs[' + index + '].complete', artifact.complete],
  ])));
  if (body.bootstrap.length === 0) lines.push('plan.bootstrap=[]');
  else body.bootstrap.forEach((bootstrap, index) => {
    lines.push('plan.bootstrap[' + index + '].argv=' + JSON.stringify(bootstrap.argv));
    lines.push(...list(prefix, 'bootstrap[' + index + '].writes', bootstrap.writes));
  });
  if (body.dependencies.length === 0) lines.push('plan.dependencies=[]');
  else body.dependencies.forEach((dependency, index) => lines.push(...fields(prefix, [
    ['dependencies[' + index + '].grant.name', dependency.grant.name],
    ['dependencies[' + index + '].grant.requestedRange', dependency.grant.requestedRange],
    ['dependencies[' + index + '].grant.scope', dependency.grant.scope],
    ['dependencies[' + index + '].grant.installDir', dependency.grant.installDir],
    ['dependencies[' + index + '].observedVersion', dependency.observedVersion],
  ])));
  return {
    id: 'plan:' + current.ref.id,
    text: lines.join('\n'),
    sourceRefs: ['plan:' + refText(current.ref), 'policy:' + refText(body.policyRef), ...current.sourceRefs],
    producer: plan.kind === 'adopted' ? 'system' : 'agent',
    status: plan.kind === 'adopted' ? 'current' : 'unknown',
  };
}

function publicationEntry(publication: VContextPublicationProjection): ContentEntry {
  const lines = fields('publication.', [
    ['pagePathTemplate', publication.pagePathTemplate],
    ['pagePath', publication.pagePath],
    ['step', publication.step],
    ['checkpoint', publication.checkpoint],
    ['checkpointEventRef', publication.checkpointEventRef],
  ]);
  lines.push(...list('publication.', 'sourceRefs', publication.sourceRefs.map(refText)));
  if (publication.receipt) lines.push(...fields('publication.', [
    ['receipt.path', publication.receipt.path],
    ['receipt.sha256', publication.receipt.sha256],
    ['receipt.mediaType', publication.receipt.mediaType],
    ['receipt.complete', publication.receipt.complete],
  ]));
  else lines.push('publication.receipt=missing');
  const accepted = publication.acceptedReview;
  lines.push(...fields('publication.', [
    ['acceptedReview.status', accepted ? 'accepted' : 'missing'],
    ['acceptedReview.reviewTaskId', accepted?.reviewTaskId],
    ['acceptedReview.targetTaskId', accepted?.targetTaskId],
    ['acceptedReview.eventRef', accepted?.eventRef],
    ['policyRef', accepted ? refText(accepted.policyRef) : null],
    ['planRef', accepted ? refText(accepted.planRef) : null],
    ['codeDigest', accepted?.codeDigest],
  ]));
  const sourceRefs = [
    ...(publication.checkpointEventRef ? [publication.checkpointEventRef] : []),
    ...publication.sourceRefs.map(ref => 'contract-ref:' + refText(ref)),
    ...(accepted ? [
      'task:' + accepted.reviewTaskId,
      'task:' + accepted.targetTaskId,
      accepted.eventRef,
      'policy:' + refText(accepted.policyRef),
      'plan:' + refText(accepted.planRef),
    ] : []),
    ...(publication.receipt ? [publication.receipt.path] : []),
  ];
  return { id: 'publication-state', text: lines.join('\n'), sourceRefs, producer: 'system', status: accepted ? 'current' : 'unknown' };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

export function projectVContext(input: VContextProjectionInput): RoleContractView {
  const spec = specEntry(input.specCard);
  const policy = policyEntry(input.policy);
  const plan = planEntry(input.plan);
  const publication = input.publication ? publicationEntry(input.publication) : null;
  const continuationFacts = input.base.scenario === 'resume'
    ? [policy, plan, ...(publication ? [publication] : [])]
    : [];
  const unknownIssues: ContentEntry[] = input.base.issues
    .filter(issue => issue.status === 'unknown')
    .map(issue => ({
      id: 'issue-source:' + scalar(issue.ref),
      text: scalar(issue.text ?? 'issue ref=' + issue.ref + ' status=unknown; detail unavailable'),
      sourceRefs: issue.sourceRefs ?? [],
      producer: issue.sourceRefs?.some(ref => ref.startsWith('event:')) ? 'system' : 'agent',
      status: 'unknown',
    }));
  return {
    ...input.base,
    task: [...input.task, spec],
    basis: [policy, plan, ...(publication ? [publication] : []), ...unknownIssues],
    delivery: [...input.base.delivery, ...continuationFacts],
    references: unique([
      ...input.references,
      ...spec.sourceRefs,
      ...policy.sourceRefs,
      ...plan.sourceRefs,
      ...(publication?.sourceRefs ?? []),
    ]),
  };
}
